/**
 * ============================================================================
 * 平台无关的同步引擎
 * ============================================================================
 *
 * 这段逻辑原本内嵌在 `durable-objects.ts` 的 `VultroSyncDO` 里，但它其实
 * 完全与 Cloudflare 无关：
 *
 * - 它只通过 HTTP `/internal/*` 与事务器通信（`callTransactor`）；
 * - WebSocket 只用到 `send` / `close` 这类最小接口；
 * - 定时 Ping 通过一个可注入的「闹钟」回调实现，而不是绑定 DO alarm。
 *
 * 把它抽出来后，Cloudflare（Durable Object + `WebSocketPair`）和 Bun
 * （`Bun.serve` 的 websocket handler）可以复用同一份订阅/广播/认证逻辑，
 * 协议行为天然一致——否则两边各写一遍必然会漂移。
 *
 * 设计约束：
 * - 引擎不持有平台对象，只接收「已建立的连接」；
 * - 连接抽象为 `SyncSocketLike`，只要求 `send(string)` 和可选 `close()`；
 * - 事务调用通过 `SyncTransactor` 注入，Bun 版可以直接走进程内函数，
 *   CF 版走 DO stub 的 `fetch`。
 */

import {
  decodeU64,
  encodeU64,
  initialVersion,
  type ActionResponseMessage,
  type AuthErrorMessage,
  type ClientMessage,
  type ModifyQuerySetMessage,
  type MutationResponseMessage,
  type QueryResultModification,
  type ServerMessage,
  type SyncVersion,
  type TransitionMessage,
} from "./sync-protocol.ts";
import { serializeError } from "./values.ts";

/** 一个已建立的 WebSocket 连接需要的最小能力。 */
export interface SyncSocketLike {
  /** 发送一条文本帧。 */
  send(data: string): void;
  /** 关闭连接；不提供时引擎只标记 closed 并停止发送。 */
  close?(code?: number, reason?: string): void;
}

/**
 * 事务器调用接口。
 *
 * 返回一个 `Response`，语义与现有 `/internal/*` HTTP 路由一致，这样 CF 版
 * 可以原样复用 `fetch` 调用，Bun 版则用 `createHttpApi` 直接调用
 * （`createHttpApi` 的返回值本身就是 `(request: Request) => Promise<Response>`）。
 */
export interface SyncTransactor {
  fetch(request: Request): Promise<Response>;
}

/** 一条订阅 query 的描述。 */
export interface SyncQueryEntry {
  queryId: number;
  path: string;
  args: unknown[];
  componentPath?: string;
}

/** 一个连接的内存状态。 */
export interface SyncConnection {
  id: string;
  ws: SyncSocketLike;
  connected: boolean;
  closed: boolean;
  sessionId?: string;
  /** 该连接当前已知的同步版本。 */
  version: SyncVersion;
  /** 通过 JWT 验签得到的身份；匿名连接为 undefined。 */
  identity?: unknown;
  /** 是否允许调用 `_system/*`（Admin 连接 + localhost / 正确 token）。 */
  allowSystem: boolean;
  /** 连接是否来自 localhost（用于本地 dashboard 的 Admin 授权）。 */
  local?: boolean;
  /** 该连接订阅的 query：queryId -> 描述。 */
  queries: Map<number, SyncQueryEntry>;
  /** 客户端消息串行队列，防止并发修改同一个连接状态。 */
  messageQueue: Promise<void>;
  /** 发送队列，保证 Transition / Response 的发送顺序。 */
  sendQueue: Promise<void>;
  lastSeen: number;
}

/** 引擎构造参数。 */
export interface SyncEngineOptions {
  /** 与事务器通信的通道。 */
  transactor: SyncTransactor;
  /** 系统 UDF 的 admin token；未配置时仅本机连接受信。 */
  adminToken?: string;
  /**
   * 定时 Ping。
   *
   * DO 版传入基于 `setAlarm` 的实现，Bun 版传入 `setInterval`。
   * 引擎只负责在连接集合变化时调用它，不关心底层调度方式。
   */
  schedulePing?: (runAt: number) => void;
  /** 日志输出；默认 `console.error`。 */
  onError?: (error: unknown) => void;
}

/**
 * 同步引擎。
 *
 * 一个实例管理一组连接。Cloudflare 上每个 SyncDO 实例持有一个引擎；
 * Bun 上整个进程持有单个引擎（单进程天然就是「一个 shard」）。
 */
export class SyncEngine {
  private readonly connections = new Map<string, SyncConnection>();
  private latestVersion = 0;
  private versionPromise?: Promise<number>;
  private nextConnectionId = 1;
  private readonly adminToken?: string;
  private readonly onError: (error: unknown) => void;

  constructor(private readonly options: SyncEngineOptions) {
    this.adminToken = options.adminToken;
    this.onError = options.onError ?? ((error) => console.error("[vultro]", error));
  }

  /** 当前连接数，供 /health 与 dashboard 使用。 */
  get connectionCount(): number {
    return this.connections.size;
  }

  /** 最近一次已知的提交版本。 */
  get version(): number {
    return this.latestVersion;
  }

  /**
   * 注册一个新连接。
   *
   * 平台层负责完成 WebSocket 握手（CF 的 `WebSocketPair`、Bun 的
   * `server.upgrade`），然后把「服务端这一半」交给引擎。
   *
   * `options.local` 表示「这次连接是否来自本机」。它**必须**由平台层基于
   * 真实连接来源判定（Bun 用 `server.requestIP`），不能从 hostname 推导；
   * 拿不准时传 `false`。
   */
  attach(ws: SyncSocketLike, options: { local?: boolean } = {}): SyncConnection {
    const connection: SyncConnection = {
      id: `conn_${this.nextConnectionId++}`,
      ws,
      connected: false,
      closed: false,
      version: initialVersion(),
      queries: new Map(),
      messageQueue: Promise.resolve(),
      sendQueue: Promise.resolve(),
      lastSeen: Date.now(),
      allowSystem: false,
      local: options.local,
    };
    this.connections.set(connection.id, connection);
    this.requestPing();
    return connection;
  }

  /**
   * 处理一条客户端消息。
   *
   * 同一连接的消息必须串行：`ModifyQuerySet` 与 `Mutation` 共享版本状态，
   * 并发处理会让版本号交错，客户端会卡在等 Transition 上。
   */
  receive(connection: SyncConnection, raw: string): Promise<void> {
    connection.lastSeen = Date.now();
    const run = () =>
      this.handleClientMessage(connection, raw).catch((error) => {
        this.onError(error);
        this.send(connection, {
          type: "FatalError",
          error: error instanceof Error ? error.message : String(error),
        });
        this.closeConnection(connection);
      });
    connection.messageQueue = connection.messageQueue.then(run, run);
    return connection.messageQueue;
  }

  /** 标记连接已关闭；幂等。 */
  detach(connection: SyncConnection): void {
    this.closeConnection(connection);
  }

  /**
   * 数据变更后通知所有连接。
   *
   * `version` 是提交时间戳；引擎会把它写进 Transition 的 `endVersion.ts`，
   * 客户端据此 resolve 刚刚完成的 mutation。
   */
  async notify(version: number): Promise<number> {
    await this.broadcast(version);
    return this.latestVersion;
  }

  /** 向所有连接发送 Ping；由平台层的定时器调用。 */
  ping(): void {
    for (const connection of this.connections.values()) {
      this.send(connection, { type: "Ping" });
    }
    this.requestPing();
  }

  // --------------------------------------------------------------------------
  // 内部实现
  // --------------------------------------------------------------------------

  /** 请求平台层在 30 秒后再触发一次 Ping。 */
  private requestPing(): void {
    if (this.connections.size === 0) return;
    this.options.schedulePing?.(Date.now() + 30_000);
  }

  private async handleClientMessage(
    connection: SyncConnection,
    raw: string,
  ): Promise<void> {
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
    const added: SyncQueryEntry[] = [];

    for (const modification of message.modifications) {
      if (modification.type === "Add") {
        const entry: SyncQueryEntry = {
          queryId: modification.queryId,
          path: modification.udfPath,
          args: Array.isArray(modification.args) ? modification.args : [],
          ...(modification.componentPath
            ? { componentPath: modification.componentPath }
            : {}),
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
      const results = await this.runQueries(
        added,
        connection.identity,
        connection.allowSystem,
      );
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
      // `x-vultro-notify: false` 表示由同步引擎自己广播，避免重复通知。
      const result = await this.callTransactor(
        "/internal/public-mutation",
        {
          path: message.udfPath,
          args: message.args,
          componentPath: message.componentPath,
          identity: connection.identity,
          allowSystem: connection.allowSystem,
        },
        { "x-vultro-notify": "false" },
      );

      const body = (await result.json()) as {
        status: "success" | "error";
        value?: unknown;
        version?: number;
        errorMessage?: string;
        errorData?: unknown;
        logLines?: string[];
      };

      if (body.status === "success") {
        const version = Number(body.version ?? 0);
        if (version > this.latestVersion) this.latestVersion = version;
        const response: MutationResponseMessage = {
          type: "MutationResponse",
          requestId: message.requestId,
          success: true,
          result: body.value,
          logLines: body.logLines ?? [],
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
          logLines: body.logLines ?? [],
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
      const result = await this.callTransactor("/internal/public-action", {
        path: message.udfPath,
        args: message.args,
        componentPath: message.componentPath,
        identity: connection.identity,
        allowSystem: connection.allowSystem,
      });
      const body = (await result.json()) as {
        status: "success" | "error";
        value?: unknown;
        errorMessage?: string;
        errorData?: unknown;
        logLines?: string[];
      };
      const response: ActionResponseMessage =
        body.status === "success"
          ? {
              type: "ActionResponse",
              requestId: message.requestId,
              success: true,
              result: body.value,
              logLines: body.logLines ?? [],
            }
          : {
              type: "ActionResponse",
              requestId: message.requestId,
              success: false,
              result: body.errorMessage ?? "Action failed",
              errorData: body.errorData,
              logLines: body.logLines ?? [],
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
   * Admin 认证只比对 admin token 或 localhost；User 认证把 JWT 交给
   * `/internal/authenticate` 验签，失败则回 AuthError。
   */
  private async handleAuthenticate(
    connection: SyncConnection,
    message: Extract<ClientMessage, { type: "Authenticate" }>,
  ): Promise<void> {
    const latest = await this.getLatestVersion();
    let identity: unknown;

    if (message.tokenType === "Admin") {
      connection.identity = undefined;
      // 配了 adminToken 时**只认 token**，本机来源不能短路它。
      //
      // 否则反向代理场景下（socket 地址全是 127.0.0.1，`local` 为 true）
      // 任何客户端发一个空 Admin token 就能拿到系统 UDF 权限，token 形同虚设。
      // 已实测复现。`local` 只在「完全没配 token」时才作为受信依据。
      connection.allowSystem =
        this.adminToken !== undefined
          ? message.value === this.adminToken
          : connection.local === true;
      const identityVersion = Math.max(
        connection.version.identity,
        message.baseVersion + 1,
      );
      // 认证完成后重跑已有订阅。
      //
      // 如果客户端在 Admin 认证**之前**就订阅了 `_system/frontend/*`，那次
      // 查询会因 allowSystem=false 以 QueryFailed 结束，且不会被自动重试；
      // 这里补一次重跑，让这类连接在认证后恢复。
      //
      // 注意：官方 dashboard 的登录流程是「先认证、再渲染并订阅」，正常
      // 情况下不会触发这个时序，因此它不是 Schema 页 loading 的原因
      // （那个问题出在请求路径的双斜杠上）。这里只是补齐协议健壮性。
      await this.refreshConnection(connection, latest, identityVersion);
      return;
    }
    connection.allowSystem = false;

    if (message.tokenType === "User" && typeof message.value === "string") {
      try {
        const response = await this.callTransactor("/internal/authenticate", {
          token: message.value,
        });
        const body = (await response.json()) as {
          identity?: unknown;
          authEnabled?: boolean;
        };
        identity = body.identity ?? undefined;
        if (body.authEnabled === false) {
          // 服务端没有配置 auth：按匿名连接处理，不向客户端抛 AuthError。
          connection.identity = undefined;
          const identityVersion = Math.max(
            connection.version.identity,
            message.baseVersion + 1,
          );
          // 身份变化后重跑订阅：之前的查询可能是按匿名身份执行的。
          await this.refreshConnection(connection, latest, identityVersion);
          return;
        }
      } catch {
        identity = undefined;
      }
      if (!identity) {
        const error: AuthErrorMessage = {
          type: "AuthError",
          error: "Invalid authentication token",
          baseVersion: message.baseVersion,
          authUpdateAttempted: true,
        };
        await this.enqueueSend(connection, () => this.send(connection, error));
        return;
      }
    }

    connection.identity = identity;
    const identityVersion = Math.max(
      connection.version.identity,
      message.baseVersion + 1,
    );
    // 身份变化后重跑订阅，让依赖 ctx.auth 的 query 拿到新结果。
    await this.refreshConnection(connection, latest, identityVersion);
  }

  // --------------------------------------------------------------------------
  // 订阅刷新与广播
  // --------------------------------------------------------------------------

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
      await this.refreshConnection(connection, version);
    }
  }

  /**
   * 重新执行单个连接的全部订阅并下发结果。
   *
   * 两处调用：
   * - 数据变更广播（`broadcast`），让所有订阅拿到新快照；
   * - 认证状态变化（`handleAuthenticate`），重跑此前以 `QueryFailed`
   *   结束的订阅（例如认证前就订阅的系统 UDF）。
   */
  private async refreshConnection(
    connection: SyncConnection,
    version: number,
    identityVersion?: number,
  ): Promise<void> {
    const queries = [...connection.queries.values()];
    const modifications: QueryResultModification[] = [];

    if (queries.length > 0) {
      try {
        const results = await this.runQueries(
          queries,
          connection.identity,
          connection.allowSystem,
        );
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
    // 客户端需要它来 resolve 刚刚完成的 mutation / 认证。
    await this.enqueueSend(connection, () =>
      this.sendTransition(connection, modifications, version, undefined, identityVersion),
    );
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

  // --------------------------------------------------------------------------
  // 与事务器的通信
  // --------------------------------------------------------------------------

  private async runQueries(
    queries: SyncQueryEntry[],
    identity?: unknown,
    allowSystem?: boolean,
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
      identity,
      allowSystem: allowSystem ?? false,
      queries: queries.map((query) => ({
        id: query.queryId,
        path: query.path,
        args: query.args,
        componentPath: query.componentPath,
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
    const init: RequestInit = {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    };
    const response = await this.options.transactor.fetch(
      new Request(`https://vultro.internal${path}`, init),
    );
    if (!response.ok && response.status !== 560) {
      throw new Error(`transactor ${path} failed with HTTP ${response.status}`);
    }
    return response;
  }

  // --------------------------------------------------------------------------
  // 发送工具
  // --------------------------------------------------------------------------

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

  private closeConnection(connection: SyncConnection): void {
    if (connection.closed) return;
    connection.closed = true;
    this.connections.delete(connection.id);
    try {
      connection.ws.close?.(1000, "closed");
    } catch {
      // 连接可能已被对端关闭，忽略。
    }
  }
}

/** WebSocket 事件数据可能是 string / ArrayBuffer / TypedArray。 */
export function syncSocketDataToString(data: unknown): string {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
  }
  return String(data);
}

/**
 * 判断 hostname 是否为本机。
 *
 * **不要用它来决定「是否受信」**：hostname 来自请求的 Host 头，客户端可以
 * 伪造（实测伪造 `Host: localhost` 就能让 `new URL(request.url).hostname`
 * 变成 `localhost`）。这个函数只适合「显示 / 日志」这类无安全后果的场景。
 *
 * 判断连接是否真的来自本机，要用平台提供的真实远端地址：
 * - Bun：`server.requestIP(request)?.address`；
 * - Cloudflare：DO 内无法区分公网来源，只能依赖 adminToken。
 */
export function isLocalHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "0.0.0.0" ||
    hostname === "::1" ||
    hostname.endsWith(".localhost")
  );
}
