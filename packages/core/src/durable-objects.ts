import { DashboardService, type DashboardOptions } from "./dashboard.ts";
import { createHttpApi, type HttpApi } from "./http.ts";
import { createRuntimeWorker } from "./worker.ts";
import type {
  DurableObjectNamespaceLike,
  DurableObjectStateLike,
  RuntimeEnv,
} from "./platform.ts";
import type { RuntimeOptions } from "./runtime.ts";
import { Runtime } from "./runtime.ts";
import { createDurableObjectSqlExecutor } from "./sql.ts";
import {
  decodeU64,
  encodeU64,
  initialVersion,
  type ActionResponseMessage,
  type ClientMessage,
  type ModifyQuerySetMessage,
  type MutationResponseMessage,
  type QueryResultModification,
  type ServerMessage,
  type SyncVersion,
  type TransitionMessage,
} from "./sync-protocol.ts";
import { serializeError } from "./values.ts";

/**
 * ============================================================================
 * Cloudflare Durable Object 实现
 * ============================================================================
 *
 * 整体结构（与 Concave 的 Cloudflare 部署拓扑一致）：
 *
 *   浏览器 / Convex 客户端
 *          │
 *          ├── /api/query|mutation|action ──► VultroDO（事务 + 存储）
 *          │
 *          └── /api/<version>/sync (WS) ────► VultroSyncDO（订阅 + 广播）
 *                                                    │
 *                                                    └── 内部 query 调用 VultroDO
 *
 * VultroDO：
 *   - 真正的“事务器”，所有写入都经过它串行提交；
 *   - 持有 DocumentStore 与函数运行时；
 *   - 提交后通过 `onCommit` 通知 VultroSyncDO。
 *
 * VultroSyncDO：
 *   - 管理 WebSocket 连接、每个连接的 query 集合与同步版本；
 *   - 收到提交通知后重新执行订阅 query，向客户端推送 Transition；
 *   - 客户端通过 WebSocket 发起的 mutation/action 也由它转发给 VultroDO。
 */

/** 一个 WebSocket 连接对应的内存状态。 */
interface SyncConnection {
  id: string;
  ws: any;
  connected: boolean;
  closed: boolean;
  sessionId?: string;
  /** 该连接当前已知的同步版本。 */
  version: SyncVersion;
  /** 该连接订阅的 query：queryId -> 描述。 */
  queries: Map<number, { queryId: number; path: string; args: unknown[] }>;
  /** 客户端消息串行队列，防止并发修改同一个连接状态。 */
  messageQueue: Promise<void>;
  /** 发送队列，保证 Transition / Response 的发送顺序。 */
  sendQueue: Promise<void>;
  lastSeen: number;
}

interface VultroDOOptions {
  schema?: unknown;
  modules: Record<string, unknown>;
  /** Dashboard 配置；默认启用、无 token、非只读。 */
  dashboard?: DashboardOptions;
}

const SYNC_INSTANCE_NAME = "global";
const TRANSACTOR_INSTANCE_NAME = "global";

/**
 * 创建一个完整的 Cloudflare 运行时组合。
 *
 * 返回值可以直接用于 Worker 入口：
 *
 * ```ts
 * const runtime = createRuntime({ schema, modules: { messages } });
 * export const { VultroDO, VultroSyncDO } = runtime;
 * export default runtime.worker;
 * ```
 */
export function createRuntime(options: VultroDOOptions) {
  /**
   * 事务 Durable Object。
   *
   * 每个 DO 实例拥有独立的 SQLite 存储，但当前 play 应用只使用一个
   * 名为 "global" 的实例，以获得全局有序的事务提交。
   */
  class VultroDO {
    private readonly runtime: Runtime;
    private readonly http: HttpApi;
    private readonly state: DurableObjectStateLike;
    private readonly env: RuntimeEnv;

    constructor(state: DurableObjectStateLike, env: RuntimeEnv) {
      this.state = state;
      this.env = env;

      if (!state.storage.sql) {
        throw new Error(
          "VultroDO requires a SQLite-backed Durable Object. Configure the export with storage: \"sqlite\".",
        );
      }

      // DO 的 `transactionSync` 不能作为一个裸函数传递，必须通过 storage 调用。
      const storage = state.storage;
      const transactionSync = storage.transactionSync
        ? <T>(fn: () => T): T => storage.transactionSync!(fn)
        : undefined;

      const sql = createDurableObjectSqlExecutor(state.storage.sql, transactionSync);

      this.runtime = new Runtime({
        sql,
        schema: options.schema,
        modules: options.modules,
        onCommit: (version) => this.notifySync(version),
      } satisfies RuntimeOptions);

      // Dashboard 配置优先级：显式 options > 环境变量 > 默认值。
      // 生产环境建议设置 VULTRO_ADMIN_TOKEN，或设置
      // VULTRO_DASHBOARD_READ_ONLY=true 只暴露只读视图。
      const envDashboard: DashboardOptions = {
        adminToken:
          typeof env.VULTRO_ADMIN_TOKEN === "string"
            ? env.VULTRO_ADMIN_TOKEN
            : undefined,
        readOnly: env.VULTRO_DASHBOARD_READ_ONLY === "true",
        enabled: env.VULTRO_DASHBOARD !== "false",
      };
      const dashboardOptions = { ...envDashboard, ...options.dashboard };
      this.http = createHttpApi(this.runtime, {
        dashboard: new DashboardService(this.runtime, dashboardOptions),
      });
    }

    /**
     * 所有 HTTP 请求都交给 http API 处理。
     *
     * 这里同时承载公开路由与 `/internal/*` 路由：
     * - 公开路由由 Worker 转发而来；
     * - 内部路由只由 VultroSyncDO 通过 Service Binding / DO stub 调用。
     */
    async fetch(request: Request): Promise<Response> {
      return this.http(request);
    }

    /**
     * 提交后通知同步层。
     *
     * 使用 `waitUntil` 让通知在响应返回后继续执行，避免 mutation 的
     * 延迟受到 WebSocket 广播影响；同时避免 SyncDO 与 VultroDO 之间
     * 因为同步等待而产生循环依赖。
     */
    private notifySync(version: number): void {
      const namespace = this.env.VULTRO_SYNC_DO as DurableObjectNamespaceLike | undefined;
      if (!namespace) return;
      const stub = namespace.get(namespace.idFromName(SYNC_INSTANCE_NAME));
      const promise = stub
        .fetch(
          new Request("https://sync.internal/notify", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ version }),
          }),
        )
        .catch((error) => {
          // 同步层不可用时不应该影响写入本身；客户端会在下次订阅时恢复。
          console.error("Failed to notify VultroSyncDO:", error);
        });
      this.state.waitUntil?.(promise);
    }
  }

  /**
   * 同步 Durable Object。
   *
   * 负责保存每个 WebSocket 连接的订阅集合，并在数据变更后重新执行 query。
   * 连接状态保存在内存中：标准 WebSocket API 下 DO 会随连接保持存活；
   * 如果未来需要 Hibernation，需要把连接状态持久化到 storage。
   */
  class VultroSyncDO {
    private readonly state: DurableObjectStateLike;
    private readonly env: RuntimeEnv;
    private readonly connections = new Map<string, SyncConnection>();
    private latestVersion = 0;
    private versionPromise?: Promise<number>;
    private nextConnectionId = 1;
    /** 保活定时器；连接全部关闭后会清理。 */
    private pingTimer: ReturnType<typeof setInterval> | undefined;

    constructor(state: DurableObjectStateLike, env: RuntimeEnv) {
      this.state = state;
      this.env = env;
    }

    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);

      if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        return this.acceptWebSocket();
      }

      if (url.pathname === "/notify") {
        const body = (await request.json()) as { version?: number };
        const version = Number(body.version ?? 0);
        if (version > this.latestVersion) this.latestVersion = version;
        await this.broadcast(version);
        return Response.json({ ok: true, connections: this.connections.size });
      }

      if (url.pathname === "/health") {
        return Response.json({
          ok: true,
          connections: this.connections.size,
          latestVersion: this.latestVersion,
        });
      }

      return new Response("Not found", { status: 404 });
    }

    /** DO 的 alarm：定期给客户端发送 Ping，避免连接因 60 秒无消息被客户端主动断开。 */
    async alarm(): Promise<void> {
      for (const connection of this.connections.values()) {
        this.send(connection, { type: "Ping" });
      }
      this.schedulePing();
    }

    // ------------------------------------------------------------------------
    // WebSocket 生命周期
    // ------------------------------------------------------------------------

    private acceptWebSocket(): Response {
      const pair = new (globalThis as any).WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      server.accept();

      const connection: SyncConnection = {
        id: `conn_${this.nextConnectionId++}`,
        ws: server,
        connected: false,
        closed: false,
        version: initialVersion(),
        queries: new Map(),
        messageQueue: Promise.resolve(),
        sendQueue: Promise.resolve(),
        lastSeen: Date.now(),
      };
      this.connections.set(connection.id, connection);
      this.ensurePingTimer();

      server.addEventListener("message", (event: MessageEvent) => {
        connection.lastSeen = Date.now();
        const raw = dataToString(event.data);
        // 同一个连接的消息必须串行处理：ModifyQuerySet 与 Mutation
        // 共享版本状态，并发处理会导致版本号交错。
        const run = () =>
          this.handleClientMessage(connection, raw).catch((error) => {
            this.send(connection, {
              type: "FatalError",
              error: error instanceof Error ? error.message : String(error),
            });
            this.closeConnection(connection);
          });
        connection.messageQueue = connection.messageQueue.then(run, run);
      });

      server.addEventListener("close", () => this.closeConnection(connection));
      server.addEventListener("error", () => this.closeConnection(connection));

      this.schedulePing();
      return new Response(null, { status: 101, webSocket: client } as ResponseInit);
    }

    private closeConnection(connection: SyncConnection): void {
      if (connection.closed) return;
      connection.closed = true;
      this.connections.delete(connection.id);
      try {
        connection.ws.close();
      } catch {
        // 已经关闭时忽略。
      }
      if (this.connections.size === 0) {
        this.stopPingTimer();
        const deleteAlarm = this.state.storage.deleteAlarm;
        if (deleteAlarm) {
          void deleteAlarm.call(this.state.storage).catch(() => {
            // 某些测试环境没有 alarm 支持，忽略即可。
          });
        }
      }
    }

    /**
     * 保活。
     *
     * Convex 客户端超过 60 秒收不到任何服务端消息会主动断开（InactiveServer）。
     * 对长时间没有数据变化的订阅来说，必须由服务端定期发送 Ping。
     *
     * 这里同时使用 `setInterval` 和 DO alarm：
     * - `setInterval` 在本地 dev / 长时间存活的 DO 中最直接；
     * - alarm 作为兜底，在定时器被清理或 DO 被唤醒后仍能恢复保活。
     */
    private ensurePingTimer(): void {
      if (this.pingTimer !== undefined) return;
      this.pingTimer = setInterval(() => {
        if (this.connections.size === 0) {
          this.stopPingTimer();
          return;
        }
        for (const connection of this.connections.values()) {
          this.send(connection, { type: "Ping" });
        }
      }, 25_000);
    }

    private stopPingTimer(): void {
      if (this.pingTimer === undefined) return;
      clearInterval(this.pingTimer);
      this.pingTimer = undefined;
    }

    private schedulePing(): void {
      const setAlarm = this.state.storage.setAlarm;
      if (!setAlarm || this.connections.size === 0) return;
      void setAlarm.call(this.state.storage, Date.now() + 30_000).catch(() => {
        // 某些测试环境没有 alarm 支持，忽略即可。
      });
    }

    // ------------------------------------------------------------------------
    // 客户端消息
    // ------------------------------------------------------------------------

    private async handleClientMessage(connection: SyncConnection, raw: string): Promise<void> {
      let message: ClientMessage;
      try {
        message = JSON.parse(raw) as ClientMessage;
      } catch {
        this.send(connection, { type: "FatalError", error: "Invalid JSON message" });
        return;
      }
      if (connection.closed) return;

      switch (message.type) {
        case "Connect":
          // 客户端每次（重）连都会把本地 RemoteQuerySet 版本重置为 0/0/0，
          // 因此服务端也必须从初始版本重新开始。
          connection.connected = true;
          connection.sessionId = message.sessionId;
          connection.version = initialVersion();
          return;

        case "ModifyQuerySet":
          await this.handleModifyQuerySet(connection, message);
          return;

        case "Mutation":
          await this.handleMutation(connection, message);
          return;

        case "Action":
          await this.handleAction(connection, message);
          return;

        case "Authenticate":
          await this.handleAuthenticate(connection, message);
          return;

        case "Event":
          // 客户端事件（例如网络恢复）不需要服务端处理。
          return;

        default:
          return;
      }
    }

    /**
     * 处理订阅集合变更。
     *
     * 客户端会在 `ModifyQuerySet` 里同时携带 baseVersion/newVersion：
     * - baseVersion 是它认为的服务端当前版本；
     * - newVersion 是变更后的版本。
     *
     * 服务端返回的 Transition 必须满足 startVersion == 客户端本地版本，
     * endVersion.querySet == newVersion。
     */
    private async handleModifyQuerySet(
      connection: SyncConnection,
      message: ModifyQuerySetMessage,
    ): Promise<void> {
      const startVersion = { ...connection.version };
      const modifications: QueryResultModification[] = [];
      const added: Array<{ queryId: number; path: string; args: unknown[] }> = [];

      for (const modification of message.modifications) {
        if (modification.type === "Add") {
          const entry = {
            queryId: modification.queryId,
            path: modification.udfPath,
            args: Array.isArray(modification.args) ? modification.args : [],
          };
          connection.queries.set(modification.queryId, entry);
          added.push(entry);
        } else if (modification.type === "Remove") {
          connection.queries.delete(modification.queryId);
          modifications.push({ type: "QueryRemoved", queryId: modification.queryId });
        }
      }

      // 新增的 query 只需执行一次；已有的 query 会在下一次 broadcast 时刷新。
      if (added.length > 0) {
        const results = await this.runQueries(added);
        for (const result of results) {
          if (result.ok) {
            modifications.push({
              type: "QueryUpdated",
              queryId: result.id,
              value: result.value,
              logLines: [],
            });
          } else {
            modifications.push({
              type: "QueryFailed",
              queryId: result.id,
              errorMessage: result.errorMessage ?? "Query failed",
              errorData: result.errorData,
              logLines: [],
            });
          }
        }
      }

      const latest = await this.getLatestVersion();
      const querySetVersion = Math.max(message.newVersion, startVersion.querySet);
      await this.enqueueSend(connection, () =>
        this.sendTransition(connection, modifications, latest, querySetVersion),
      );

      // 如果客户端提交的 baseVersion 与服务端不一致，通常是重连后的
      // 旧消息。这里不主动断开：下一条 Transition 会从当前版本继续。
    }

    /**
     * 处理 WebSocket mutation。
     *
     * 顺序非常重要：
     * 1. 先发送 MutationResponse（带提交时间戳）；
     * 2. 再广播 Transition（endVersion.ts >= 提交时间戳）。
     *
     * 客户端在收到 MutationResponse 后会把请求标记为 Completed，
     * 等到 Transition 的时间戳追上时才真正 resolve mutation Promise。
     */
    private async handleMutation(
      connection: SyncConnection,
      message: Extract<ClientMessage, { type: "Mutation" }>,
    ): Promise<void> {
      try {
        // 走公开 mutation 路由，确保客户端不能通过 WebSocket 调用 internal 函数。
        // `x-vultro-notify: false` 表示由 SyncDO 自己广播，避免重复通知。
        const result = await this.callTransactor("/api/mutation", {
          path: message.udfPath,
          args: message.args,
        }, { "x-vultro-notify": "false" });

        const body = (await result.json()) as {
          status: "success" | "error";
          value?: unknown;
          version?: number;
          errorMessage?: string;
          errorData?: unknown;
        };

        if (body.status === "success") {
          const version = Number(body.version ?? 0);
          if (version > this.latestVersion) this.latestVersion = version;
          const response: MutationResponseMessage = {
            type: "MutationResponse",
            requestId: message.requestId,
            success: true,
            result: body.value,
            logLines: [],
            ts: encodeU64(version),
          };
          await this.enqueueSend(connection, () => this.send(connection, response));
          // 广播会重新执行所有连接的订阅，同时推进版本号。
          await this.broadcast(version);
        } else {
          const response: MutationResponseMessage = {
            type: "MutationResponse",
            requestId: message.requestId,
            success: false,
            result: body.errorMessage ?? "Mutation failed",
            errorData: body.errorData,
            logLines: [],
          };
          await this.enqueueSend(connection, () => this.send(connection, response));
        }
      } catch (error) {
        const serialized = serializeError(error);
        const response: MutationResponseMessage = {
          type: "MutationResponse",
          requestId: message.requestId,
          success: false,
          result: serialized.errorMessage,
          errorData: serialized.errorData,
          logLines: [],
        };
        await this.enqueueSend(connection, () => this.send(connection, response));
      }
    }

    private async handleAction(
      connection: SyncConnection,
      message: Extract<ClientMessage, { type: "Action" }>,
    ): Promise<void> {
      try {
        // 同样走公开 action 路由，internal action 不可从客户端触发。
        const result = await this.callTransactor("/api/action", {
          path: message.udfPath,
          args: message.args,
        });
        const body = (await result.json()) as {
          status: "success" | "error";
          value?: unknown;
          errorMessage?: string;
          errorData?: unknown;
        };
        const response: ActionResponseMessage =
          body.status === "success"
            ? {
                type: "ActionResponse",
                requestId: message.requestId,
                success: true,
                result: body.value,
                logLines: [],
              }
            : {
                type: "ActionResponse",
                requestId: message.requestId,
                success: false,
                result: body.errorMessage ?? "Action failed",
                errorData: body.errorData,
                logLines: [],
              };
        await this.enqueueSend(connection, () => this.send(connection, response));
      } catch (error) {
        const serialized = serializeError(error);
        const response: ActionResponseMessage = {
          type: "ActionResponse",
          requestId: message.requestId,
          success: false,
          result: serialized.errorMessage,
          errorData: serialized.errorData,
          logLines: [],
        };
        await this.enqueueSend(connection, () => this.send(connection, response));
      }
    }

    /**
     * 认证。
     *
     * 当前实现不验证 JWT 签名，只按协议确认身份版本，使官方客户端能正常
     * 完成认证流程。生产环境应在此处接入 JWKS 校验后再注入身份。
     */
    private async handleAuthenticate(
      connection: SyncConnection,
      message: Extract<ClientMessage, { type: "Authenticate" }>,
    ): Promise<void> {
      const latest = await this.getLatestVersion();
      const identity = Math.max(
        connection.version.identity,
        message.baseVersion + 1,
      );
      await this.enqueueSend(connection, () =>
        this.sendTransition(
          connection,
          [],
          latest,
          connection.version.querySet,
          identity,
        ),
      );
    }

    // ------------------------------------------------------------------------
    // 订阅刷新与广播
    // ------------------------------------------------------------------------

    /**
     * 数据变更后刷新所有连接的订阅。
     *
     * 为了简单，这里每次都会重跑连接的全部 query，并把结果全部下发给客户端。
     * 客户端会自行做结果比较，因此重复值不会造成错误；如果后续需要优化，
     * 可以在连接上缓存上一次的 JSON 值，只发送发生变化的 query。
     */
    private async broadcast(version: number): Promise<void> {
      if (version > this.latestVersion) this.latestVersion = version;
      for (const connection of [...this.connections.values()]) {
        if (!connection.connected || connection.closed) continue;
        const queries = [...connection.queries.values()];
        const modifications: QueryResultModification[] = [];

        if (queries.length > 0) {
          try {
            const results = await this.runQueries(queries);
            for (const result of results) {
              if (result.ok) {
                modifications.push({
                  type: "QueryUpdated",
                  queryId: result.id,
                  value: result.value,
                  logLines: [],
                });
              } else {
                modifications.push({
                  type: "QueryFailed",
                  queryId: result.id,
                  errorMessage: result.errorMessage ?? "Query failed",
                  errorData: result.errorData,
                  logLines: [],
                });
              }
            }
          } catch (error) {
            for (const query of queries) {
              const serialized = serializeError(error);
              modifications.push({
                type: "QueryFailed",
                queryId: query.queryId,
                errorMessage: serialized.errorMessage,
                errorData: serialized.errorData,
                logLines: [],
              });
            }
          }
        }

        // 即使没有订阅，也要下发一个空 Transition 推进 ts；
        // 客户端需要它来 resolve 刚刚完成的 mutation。
        await this.enqueueSend(connection, () =>
          this.sendTransition(connection, modifications, version),
        );
      }
    }

    /**
     * 发送 Transition。
     *
     * 该方法本身在发送队列中执行，因此 `connection.version` 的读取与更新
     * 不会与其他发送任务交错。
     */
    private sendTransition(
      connection: SyncConnection,
      modifications: QueryResultModification[],
      timestamp: number,
      querySetVersion?: number,
      identityVersion?: number,
    ): void {
      if (connection.closed) return;
      const startVersion = { ...connection.version };
      const endVersion: SyncVersion = {
        querySet: Math.max(querySetVersion ?? startVersion.querySet, startVersion.querySet),
        ts: encodeU64(Math.max(timestamp, decodeU64(startVersion.ts))),
        identity: Math.max(identityVersion ?? startVersion.identity, startVersion.identity),
      };
      const transition: TransitionMessage = {
        type: "Transition",
        startVersion,
        endVersion,
        modifications,
      };
      this.send(connection, transition);
      connection.version = endVersion;
    }

    // ------------------------------------------------------------------------
    // 与 VultroDO 的通信
    // ------------------------------------------------------------------------

    private async runQueries(
      queries: Array<{ queryId: number; path: string; args: unknown[] }>,
    ): Promise<
      Array<{
        id: number;
        ok: boolean;
        value?: unknown;
        errorMessage?: string;
        errorData?: unknown;
      }>
    > {
      const response = await this.callTransactor("/internal/query-batch", {
        queries: queries.map((query) => ({
          id: query.queryId,
          path: query.path,
          args: query.args,
        })),
      });
      const body = (await response.json()) as {
        results?: Array<{
          id: number;
          ok: boolean;
          value?: unknown;
          errorMessage?: string;
          errorData?: unknown;
        }>;
      };
      return Array.isArray(body.results) ? body.results : [];
    }

    private async getLatestVersion(): Promise<number> {
      if (this.latestVersion > 0) return this.latestVersion;
      if (!this.versionPromise) {
        this.versionPromise = this.callTransactor("/internal/version", undefined)
          .then(async (response) => {
            const body = (await response.json()) as { version?: number };
            const version = Number(body.version ?? 0);
            if (version > this.latestVersion) this.latestVersion = version;
            return this.latestVersion;
          })
          .catch(() => this.latestVersion)
          .finally(() => {
            this.versionPromise = undefined;
          });
      }
      return this.versionPromise;
    }

    private async callTransactor(
      path: string,
      body: unknown,
      headers: Record<string, string> = {},
    ): Promise<Response> {
      const namespace = this.env.VULTRO_DO as DurableObjectNamespaceLike | undefined;
      if (!namespace) {
        throw new Error("VULTRO_DO binding is missing; cannot execute functions");
      }
      const stub = namespace.get(namespace.idFromName(TRANSACTOR_INSTANCE_NAME));
      const init: RequestInit = {
        method: body === undefined ? "GET" : "POST",
        headers: { "content-type": "application/json", ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      };
      const response = await stub.fetch(new Request(`https://do.internal${path}`, init));
      if (!response.ok && response.status !== 560) {
        throw new Error(`VultroDO ${path} failed with HTTP ${response.status}`);
      }
      return response;
    }

    // ------------------------------------------------------------------------
    // 发送工具
    // ------------------------------------------------------------------------

    private send(connection: SyncConnection, message: ServerMessage): void {
      if (connection.closed) return;
      try {
        connection.ws.send(JSON.stringify(message));
      } catch {
        this.closeConnection(connection);
      }
    }

    private enqueueSend(connection: SyncConnection, task: () => void): Promise<void> {
      const run = () => {
        try {
          task();
        } catch (error) {
          this.closeConnection(connection);
          throw error;
        }
      };
      connection.sendQueue = connection.sendQueue.then(run, run);
      return connection.sendQueue;
    }
  }

  return {
    VultroDO,
    VultroSyncDO,
    /** Worker 默认导出，见 worker.ts。 */
    worker: createRuntimeWorker(),
  };
}

/** WebSocket 事件数据可能是 string / ArrayBuffer / TypedArray。 */
function dataToString(data: unknown): string {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
  }
  return String(data);
}
