/**
 * ============================================================================
 * 同步引擎（WebSocket 订阅）
 * ============================================================================
 *
 * 与 vultro / 官方 Convex 相同的思路：连接只暴露 `send` / `close`，
 * 真正的事务执行交给 `Engine`。这样平台差异只剩「谁来收 WebSocket 消息」，
 * 由平台适配层负责（Nitro 的 crossws、hono 的 `upgradeWebSocket` 等）。
 *
 * 协议帧定义见 `protocol.ts`；这里维护每个连接的版本、订阅集与发送队列。
 */

import { decodeArgsArray, Engine } from "./engine.ts";
import {
  type ActionResponseMessage,
  type AuthErrorMessage,
  type ClientMessage,
  decodeU64,
  encodeU64,
  initialVersion,
  type ModifyQuerySetMessage,
  type MutationResponseMessage,
  type QueryResultModification,
  type ServerMessage,
  type SyncVersion,
  type TransitionMessage,
} from "./protocol.ts";
import { convexToJson, serializeError } from "./values.ts";

/** 连接需要提供的最小能力；crossws 的 `Peer` 结构上满足它。 */
export interface SyncSocket {
  send(data: string): void;
  close?(code?: number, reason?: string): void;
}

/** 一条订阅。 */
export interface SyncQueryEntry {
  queryId: number;
  path: string;
  /** Convex 线格式的参数数组。 */
  args: unknown[];
  /** 组件路径；官方客户端订阅组件函数时会带。 */
  componentPath?: string;
}

/** 连接状态。 */
export interface SyncConnection {
  id: string;
  socket: SyncSocket;
  connected: boolean;
  closed: boolean;
  sessionId?: string;
  version: SyncVersion;
  queries: Map<number, SyncQueryEntry>;
  messageQueue: Promise<void>;
  sendQueue: Promise<void>;
  identity?: unknown;
  allowSystem: boolean;
  local: boolean;
  /** 该连接已发送过的最高 engine 版本；用于合并重复刷新。 */
  lastTransitionVersion?: number;
  /** 单连接刷新串行队列，避免 commit 通知与 MutationResponse 并发重算。 */
  refreshQueue?: Promise<void>;
}

/**
 * 可持久化的连接状态（Cloudflare Durable Object 休眠后恢复用）。
 *
 * DO 的 WebSocket 由 crossws 走 Hibernation API：进程被回收后 socket 仍然保持，
 * 但内存里的 `SyncConnection` 会丢失。把这份状态放在 peer 的 attachment /
 * DO storage 里，下一条消息到达时可以重建连接（订阅集合、身份、版本）。
 */
export interface SerializedSyncConnection {
  id: string;
  sessionId?: string;
  version: SyncVersion;
  queries: Array<[number, SyncQueryEntry]>;
  identity?: unknown;
  allowSystem: boolean;
  local: boolean;
  connected: boolean;
}

/** 同步引擎配置。 */
export interface SyncEngineOptions {
  engine: Engine;
  /** 管理 token；设置后 Admin 认证必须带 token。 */
  adminToken?: string;
  /** 自定义 token 校验；没有配置时 User token 按匿名处理。 */
  authenticate?: (token: string) => Promise<unknown | null>;
  /** Ping 间隔，默认 20 秒。 */
  pingIntervalMs?: number;
}

/** 同步引擎。 */
export class SyncEngine {
  private readonly now = Date.now.bind(Date);
  private readonly connections = new Map<string, SyncConnection>();
  private readonly engine: Engine;
  private readonly adminToken?: string;
  private readonly authenticate?: (token: string) => Promise<unknown | null>;
  private readonly pingIntervalMs: number;
  private pingTimer?: ReturnType<typeof setInterval>;
  private nextConnectionId = 1;
  /** Engine commit 监听器的取消函数；close 时释放，避免重建 SyncEngine 累积。 */
  private readonly unsubscribeCommit: () => void;

  constructor(options: SyncEngineOptions) {
    this.engine = options.engine;
    this.adminToken = options.adminToken;
    this.authenticate = options.authenticate ?? this.engine.convexAuth?.verify;
    this.pingIntervalMs = options.pingIntervalMs ?? 20_000;
    // 任何来源的成功写入（HTTP、直接调用 Engine、定时任务）都会触发这里，
    // 与官方 Convex 一样把提交广播给所有已订阅连接，不只限于 WebSocket 发起的 mutation。
    this.unsubscribeCommit = this.engine.onCommit((version) => {
      // commit 监听器是旁路：刷新失败不能变成未处理的 Promise 拒绝。
      void this.notify(version).catch((error) => {
        console.error("[convex] sync notify failed:", error);
      });
    });
  }

  /** 当前连接数。 */
  get connectionCount(): number {
    return this.connections.size;
  }

  /** 注册连接；`local` 必须由平台根据真实来源判断。 */
  attach(
    socket: SyncSocket,
    options: { local?: boolean } = {},
  ): SyncConnection {
    const connection: SyncConnection = {
      id: `conn_${this.nextConnectionId++}`,
      socket,
      connected: false,
      closed: false,
      version: initialVersion(),
      queries: new Map(),
      messageQueue: Promise.resolve(),
      sendQueue: Promise.resolve(),
      allowSystem: false,
      local: options.local === true,
    };
    this.connections.set(connection.id, connection);
    this.startPing();
    return connection;
  }

  /** 导出连接状态（用于 DO 休眠恢复）。 */
  serializeConnection(connection: SyncConnection): SerializedSyncConnection {
    return {
      id: connection.id,
      ...(connection.sessionId !== undefined
        ? { sessionId: connection.sessionId }
        : {}),
      version: { ...connection.version },
      queries: [...connection.queries.entries()].map(([id, entry]) => [
        id,
        { ...entry, args: [...entry.args] },
      ]),
      ...(connection.identity !== undefined
        ? { identity: connection.identity }
        : {}),
      allowSystem: connection.allowSystem,
      local: connection.local,
      connected: connection.connected,
    };
  }

  /** 从一个被持久化的连接状态恢复（DO 休眠唤醒后调用）。 */
  restoreConnection(
    socket: SyncSocket,
    state: SerializedSyncConnection,
  ): SyncConnection {
    const connection: SyncConnection = {
      id: state.id,
      socket,
      connected: state.connected,
      closed: false,
      ...(state.sessionId !== undefined ? { sessionId: state.sessionId } : {}),
      version: { ...state.version },
      queries: new Map(
        state.queries.map(([id, entry]) => [
          id,
          { ...entry, args: [...entry.args] },
        ]),
      ),
      messageQueue: Promise.resolve(),
      sendQueue: Promise.resolve(),
      ...(state.identity !== undefined ? { identity: state.identity } : {}),
      allowSystem: state.allowSystem,
      local: state.local,
    };
    this.connections.set(connection.id, connection);
    this.startPing();
    return connection;
  }

  /**
   * 处理一条客户端消息；同一连接的消息严格按到达顺序串行。
   *
   * 与官方 WebSocket 连接语义一致：上一条消息（尤其是 mutation / action）
   * 完成前不会开始处理下一条，避免 ModifyQuerySet、MutationResponse 与
   * Transition 乱序或读到旧版本。处理异常时发送 FatalError 并断开连接，
   * 队列本身保持可用。
   */
  receive(connection: SyncConnection, raw: string): Promise<void> {
    const run = () =>
      this.handleMessage(connection, raw).catch((error) => {
        console.error("[convex] sync message failed:", error);
        this.send(connection, {
          type: "FatalError",
          error: error instanceof Error ? error.message : String(error),
        });
        this.detach(connection);
      });
    connection.messageQueue = connection.messageQueue.then(run, run);
    return connection.messageQueue;
  }

  /** 连接关闭。 */
  detach(connection: SyncConnection): void {
    if (connection.closed) return;
    connection.closed = true;
    this.connections.delete(connection.id);
    try {
      connection.socket.close?.(1000, "closed");
    } catch {
      // 对端可能已经断开，忽略。
    }
    if (this.connections.size === 0) this.stopPing();
  }

  /** 数据变更后刷新所有连接（MVP：全量重算订阅）。 */
  async notify(version: number, force = false): Promise<void> {
    for (const connection of [...this.connections.values()]) {
      if (!connection.connected || connection.closed) continue;
      await this.refresh(connection, version, undefined, force);
    }
  }

  /** 发送 Ping。 */
  ping(): void {
    for (const connection of this.connections.values()) {
      this.send(connection, { type: "Ping" });
    }
  }

  /**
   * 关闭全部连接、停止 Ping 并取消 Engine 的提交监听。
   *
   * 可重复调用；释放后即使 Engine 继续提交，也不会再触发本实例的通知，
   * 避免 Nitro 热重载 / 测试重建时累积监听器和旧连接。
   */
  close(): void {
    this.unsubscribeCommit();
    this.stopPing();
    for (const connection of [...this.connections.values()])
      this.detach(connection);
  }

  // --------------------------------------------------------------------------
  // 内部实现
  // --------------------------------------------------------------------------

  /** JWT 到期后不能依靠旧连接或 DO 休眠恢复保留会话身份。 */
  private currentIdentity(connection: SyncConnection): unknown {
    const expiresAt = (
      connection.identity as { vultroSessionExpiresAt?: number } | undefined
    )?.vultroSessionExpiresAt;
    if (expiresAt !== undefined && this.now() >= expiresAt)
      connection.identity = undefined;
    return connection.identity;
  }

  private async handleMessage(
    connection: SyncConnection,
    raw: string,
  ): Promise<void> {
    let message: ClientMessage;
    try {
      message = JSON.parse(raw) as ClientMessage;
    } catch {
      this.send(connection, {
        type: "FatalError",
        error: "Invalid JSON message",
      });
      return;
    }
    if (connection.closed) return;

    switch (message.type) {
      case "Connect":
        connection.connected = true;
        connection.sessionId = message.sessionId;
        // 每次（重）连接，客户端本地的 RemoteQuerySet 都从 0/0/0 开始。
        connection.version = initialVersion();
        // 重连后需要重新发一次完整 Transition；旧连接的“已发送版本”不能复用。
        connection.lastTransitionVersion = undefined;
        return;
      case "ModifyQuerySet":
        return this.handleModifyQuerySet(connection, message);
      case "Mutation":
        return this.handleMutation(connection, message);
      case "Action":
        return this.handleAction(connection, message);
      case "Authenticate":
        return this.handleAuthenticate(connection, message);
      default:
        return;
    }
  }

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
        connection.queries.set(entry.queryId, entry);
        added.push(entry);
      } else if (modification.type === "Remove") {
        connection.queries.delete(modification.queryId);
        modifications.push({
          type: "QueryRemoved",
          queryId: modification.queryId,
        });
      }
    }

    // 先固定版本再读数据：读到的数据一定不早于这个版本，避免把旧快照
    // 标成读完之后才提交的新版本。
    const transitionVersion = this.engine.version;
    if (added.length > 0) {
      const results = await this.runQueries(connection, added);
      modifications.push(...results);
    }

    const querySetVersion = Math.max(message.newVersion, startVersion.querySet);
    await this.enqueueSend(connection, () =>
      this.sendTransition(
        connection,
        modifications,
        transitionVersion,
        querySetVersion,
      ),
    );
    connection.lastTransitionVersion = Math.max(
      connection.lastTransitionVersion ?? 0,
      transitionVersion,
      decodeU64(startVersion.ts),
    );
  }

  private async handleMutation(
    connection: SyncConnection,
    message: Extract<ClientMessage, { type: "Mutation" }>,
  ): Promise<void> {
    try {
      const args = decodeArgsArray(message.args);
      const { value, version } = await this.engine.runMutation(
        message.udfPath,
        args,
        {
          identity: this.currentIdentity(connection),
          allowInternal: connection.allowSystem,
          allowComponentAccess: connection.allowSystem,
          ...(message.componentPath
            ? { componentPath: message.componentPath }
            : {}),
        },
      );
      const response: MutationResponseMessage = {
        type: "MutationResponse",
        requestId: message.requestId,
        success: true,
        result: convexToJson(value ?? null),
        logLines: [],
        ts: encodeU64(version),
      };
      await this.enqueueSend(connection, () => this.send(connection, response));
      // MutationResponse 之后紧跟所有连接的 Transition，客户端据此收敛查询。
      // 即使 commit 监听器已经刷新过，也要在响应之后再发一次：客户端需要
      // 在 MutationResponse 之后看到覆盖该版本的 Transition。
      await this.notify(version, true);
    } catch (error) {
      const serialized = serializeError(error);
      const response: MutationResponseMessage = {
        type: "MutationResponse",
        requestId: message.requestId,
        success: false,
        result: serialized.errorMessage,
        ...(serialized.errorData !== undefined
          ? { errorData: serialized.errorData }
          : {}),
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
      const args = decodeArgsArray(message.args);
      const value = await this.engine.runAction(message.udfPath, args, {
        identity: this.currentIdentity(connection),
        allowInternal: connection.allowSystem,
        allowComponentAccess: connection.allowSystem,
        ...(message.componentPath
          ? { componentPath: message.componentPath }
          : {}),
      });
      const response: ActionResponseMessage = {
        type: "ActionResponse",
        requestId: message.requestId,
        success: true,
        result: convexToJson(value ?? null),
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
        ...(serialized.errorData !== undefined
          ? { errorData: serialized.errorData }
          : {}),
        logLines: [],
      };
      await this.enqueueSend(connection, () => this.send(connection, response));
    }
  }

  private async handleAuthenticate(
    connection: SyncConnection,
    message: Extract<ClientMessage, { type: "Authenticate" }>,
  ): Promise<void> {
    if (message.tokenType === "Admin") {
      connection.identity = undefined;
      connection.allowSystem =
        this.adminToken !== undefined
          ? message.value === this.adminToken
          : connection.local;
      await this.refresh(
        connection,
        this.engine.version,
        Math.max(connection.version.identity, message.baseVersion + 1),
      );
      return;
    }

    connection.allowSystem = false;

    if (message.tokenType === "User" && typeof message.value === "string") {
      if (!this.authenticate) {
        // 没有配置鉴权：与 vultro 一致，按匿名处理而不是回 AuthError，
        // 否则客户端会卡在「invalid token」的循环里。
        connection.identity = undefined;
        await this.refresh(
          connection,
          this.engine.version,
          Math.max(connection.version.identity, message.baseVersion + 1),
        );
        return;
      }
      const identity = await this.authenticate(message.value).catch(() => null);
      if (!identity) {
        connection.identity = undefined;
        const error: AuthErrorMessage = {
          type: "AuthError",
          error: "Invalid authentication token",
          baseVersion: message.baseVersion,
          authUpdateAttempted: true,
        };
        await this.enqueueSend(connection, () => this.send(connection, error));
        return;
      }
      connection.identity = identity;
      await this.refresh(
        connection,
        this.engine.version,
        Math.max(connection.version.identity, message.baseVersion + 1),
      );
      return;
    }

    connection.identity = undefined;
    await this.refresh(connection, this.engine.version);
  }

  /**
   * 重新执行一个连接的全部订阅并发送 Transition。
   *
   * 刷新按连接串行：commit 监听器和 MutationResponse 会针对同一版本各触发一次，
   * 第二个调用直接复用第一次的结果（已发送过该版本就跳过）。
   */
  private refresh(
    connection: SyncConnection,
    version: number,
    identityVersion?: number,
    force = false,
  ): Promise<void> {
    const run = async () => {
      const target = Math.max(version, this.engine.version);
      if (
        !force &&
        identityVersion === undefined &&
        (connection.lastTransitionVersion ?? -1) >= target
      ) {
        return;
      }
      // 已经为该版本发送过 Transition 时，只需在 MutationResponse 之后补一帧
      // 版本确认（空 modifications），不必重新执行一遍订阅查询。
      const alreadySent =
        identityVersion === undefined &&
        (connection.lastTransitionVersion ?? -1) >= target;
      const modifications = alreadySent
        ? []
        : await this.runQueries(connection, [...connection.queries.values()]);
      await this.enqueueSend(connection, () =>
        this.sendTransition(
          connection,
          modifications,
          target,
          undefined,
          identityVersion,
        ),
      );
      connection.lastTransitionVersion = Math.max(
        connection.lastTransitionVersion ?? 0,
        target,
      );
    };
    const next = (connection.refreshQueue ?? Promise.resolve()).then(run, run);
    connection.refreshQueue = next;
    return next;
  }

  private async runQueries(
    connection: SyncConnection,
    queries: SyncQueryEntry[],
  ): Promise<QueryResultModification[]> {
    if (queries.length === 0) return [];
    try {
      const results = await this.engine.runQueryBatch(
        queries.map((query) => ({
          id: query.queryId,
          path: query.path,
          args: query.args,
          ...(query.componentPath
            ? { componentPath: query.componentPath }
            : {}),
        })),
        {
          identity: this.currentIdentity(connection),
          allowInternal: connection.allowSystem,
          allowComponentAccess: connection.allowSystem,
        },
      );
      return results.map((result) =>
        result.ok
          ? {
              type: "QueryUpdated" as const,
              queryId: result.id,
              value: convexToJson(result.value ?? null),
              logLines: [],
            }
          : {
              type: "QueryFailed" as const,
              queryId: result.id,
              errorMessage: result.errorMessage ?? "Query failed",
              logLines: [],
            },
      );
    } catch (error) {
      const serialized = serializeError(error);
      return queries.map((query) => ({
        type: "QueryFailed" as const,
        queryId: query.queryId,
        errorMessage: serialized.errorMessage,
        logLines: [],
      }));
    }
  }

  /**
   * 发送 Transition。
   *
   * 必须在发送队列里执行：读取 / 更新 `connection.version` 不能与其它
   * 发送交错，否则客户端会因为 startVersion 不匹配而断链。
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
      querySet: Math.max(
        querySetVersion ?? startVersion.querySet,
        startVersion.querySet,
      ),
      ts: encodeU64(Math.max(timestamp, decodeU64(startVersion.ts))),
      identity: Math.max(
        identityVersion ?? startVersion.identity,
        startVersion.identity,
      ),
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

  private send(connection: SyncConnection, message: ServerMessage): void {
    if (connection.closed) return;
    try {
      connection.socket.send(JSON.stringify(message));
    } catch {
      this.detach(connection);
    }
  }

  private enqueueSend(
    connection: SyncConnection,
    task: () => void,
  ): Promise<void> {
    const run = () => {
      try {
        task();
      } catch (error) {
        this.detach(connection);
        throw error;
      }
    };
    connection.sendQueue = connection.sendQueue.then(run, run);
    return connection.sendQueue;
  }

  private startPing(): void {
    if (this.pingTimer) return;
    this.pingTimer = setInterval(() => this.ping(), this.pingIntervalMs);
    (this.pingTimer as unknown as { unref?: () => void }).unref?.();
  }

  private stopPing(): void {
    if (!this.pingTimer) return;
    clearInterval(this.pingTimer);
    this.pingTimer = undefined;
  }
}
