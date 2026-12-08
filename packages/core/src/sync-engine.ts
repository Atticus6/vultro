/**
 * ============================================================================
 * Platform-agnostic sync engine
 * ============================================================================
 *
 * This logic originally lived inside `VultroSyncDO` in `durable-objects.ts`, but
 * it is in fact completely independent of Cloudflare:
 *
 * - It talks to the transactor only over HTTP `/internal/*` (`callTransactor`);
 * - The WebSocket is only used for a minimal interface such as `send` / `close`;
 * - The periodic Ping uses an injectable "alarm" callback rather than the DO
 *   alarm.
 *
 * Extracting it lets Cloudflare (Durable Object + `WebSocketPair`) and Bun
 * (`Bun.serve`'s websocket handler) reuse the same subscription / broadcast /
 * auth logic, so the protocol behaves identically — otherwise the two
 * implementations would inevitably drift apart.
 *
 * Design constraints:
 * - The engine holds no platform objects, only "established connections";
 * - A connection is abstracted as `SyncSocketLike`, requiring only `send(string)`
 *   and an optional `close()`;
 * - Transaction calls are injected through `SyncTransactor`, so the Bun version
 *   can call an in-process function while CF goes through the DO stub's `fetch`.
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

/** The minimal capability an established WebSocket connection must provide. */
export interface SyncSocketLike {
  /** Sends one text frame. */
  send(data: string): void;
  /** Closes the connection; when absent the engine only marks it closed and stops sending. */
  close?(code?: number, reason?: string): void;
}

/**
 * The transactor call interface.
 *
 * It returns a `Response` with the same semantics as the existing `/internal/*`
 * HTTP routes, so the CF version can reuse `fetch` verbatim while the Bun
 * version calls `createHttpApi` directly (its return value already is
 * `(request: Request) => Promise<Response>`).
 */
export interface SyncTransactor {
  fetch(request: Request): Promise<Response>;
}

/** Description of one subscribed query. */
export interface SyncQueryEntry {
  queryId: number;
  path: string;
  args: unknown[];
  componentPath?: string;
}

/** In-memory state of one connection. */
export interface SyncConnection {
  id: string;
  ws: SyncSocketLike;
  connected: boolean;
  closed: boolean;
  sessionId?: string;
  /** The sync version currently known to this connection. */
  version: SyncVersion;
  /** Identity obtained by verifying the JWT; undefined for anonymous connections. */
  identity?: unknown;
  /** Whether `_system/*` may be called (admin connection + localhost / valid token). */
  allowSystem: boolean;
  /** Whether the connection came from localhost (used for local dashboard admin auth). */
  local?: boolean;
  /** Queries subscribed by this connection: queryId -> description. */
  queries: Map<number, SyncQueryEntry>;
  /** Serial queue for client messages, preventing concurrent mutation of the same connection state. */
  messageQueue: Promise<void>;
  /** Send queue, preserving the order of Transition / Response frames. */
  sendQueue: Promise<void>;
  lastSeen: number;
}

/** Engine constructor options. */
export interface SyncEngineOptions {
  /** Channel used to talk to the transactor. */
  transactor: SyncTransactor;
  /** Admin token for the system UDFs; when unset only local connections are trusted. */
  adminToken?: string;
  /**
   * Periodic Ping.
   *
   * The DO version passes a `setAlarm`-based implementation and the Bun version
   * a `setInterval`. The engine only calls it when the connection set changes and
   * does not care how the platform schedules it.
   */
  schedulePing?: (runAt: number) => void;
  /** Log sink; defaults to `console.error`. */
  onError?: (error: unknown) => void;
}

/**
 * The sync engine.
 *
 * One instance manages a set of connections. On Cloudflare each SyncDO instance
 * holds one engine; on Bun the whole process holds a single engine (a single
 * process is naturally "one shard").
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

  /** Current connection count, used by /health and the dashboard. */
  get connectionCount(): number {
    return this.connections.size;
  }

  /** The most recent known commit version. */
  get version(): number {
    return this.latestVersion;
  }

  /**
   * Registers a new connection.
   *
   * The platform layer performs the WebSocket handshake (CF's `WebSocketPair`,
   * Bun's `server.upgrade`) and then hands the "server half" to the engine.
   *
   * `options.local` says "whether this connection came from the local machine".
   * It **must** be determined by the platform from the real connection source
   * (Bun uses `server.requestIP`), never derived from the hostname; pass `false`
   * if unsure.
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
   * Handles one client message.
   *
   * Messages of the same connection must be serialized: `ModifyQuerySet` and
   * `Mutation` share version state, and handling them concurrently interleaves
   * the versions so the client stalls waiting for a Transition.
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

  /** Marks the connection closed; idempotent. */
  detach(connection: SyncConnection): void {
    this.closeConnection(connection);
  }

  /**
   * Notifies all connections after a data change.
   *
   * `version` is the commit timestamp; the engine writes it into
   * `endVersion.ts` of the Transition, and the client uses it to resolve the
   * mutation that just completed.
   */
  async notify(version: number): Promise<number> {
    await this.broadcast(version);
    return this.latestVersion;
  }

  /** Sends a Ping to all connections; called by the platform timer. */
  ping(): void {
    for (const connection of this.connections.values()) {
      this.send(connection, { type: "Ping" });
    }
    this.requestPing();
  }

  // --------------------------------------------------------------------------
  // Internals
  // --------------------------------------------------------------------------

  /** Asks the platform layer to fire another Ping in 30 seconds. */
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
        // Every (re)connect resets the client's local RemoteQuerySet version to
        // 0/0/0, so the server has to restart from the initial version as well.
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
        // Client events (a network recovery, for example) need no server handling.
        return;

      default:
        return;
    }
  }

  /**
   * Handles a subscription set change.
   *
   * The client sends both baseVersion/newVersion in `ModifyQuerySet`:
   * - baseVersion is the server version it believes is current;
   * - newVersion is the version after the change.
   *
   * The Transition returned by the server must satisfy startVersion == the
   * client's local version and endVersion.querySet == newVersion.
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

    // New queries only need to run once; existing ones refresh on the next broadcast.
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

    // A client baseVersion that does not match the server is usually a stale
    // message after a reconnect. Do not disconnect: the next Transition continues
    // from the current version.
  }

  /**
   * Handles a WebSocket mutation.
   *
   * The order matters a lot:
   * 1. Send MutationResponse first (with the commit timestamp);
   * 2. Then broadcast the Transition (endVersion.ts >= commit timestamp).
   *
   * After MutationResponse the client marks the request as Completed and only
   * resolves the mutation promise once the Transition timestamp catches up.
   */
  private async handleMutation(
    connection: SyncConnection,
    message: Extract<ClientMessage, { type: "Mutation" }>,
  ): Promise<void> {
    try {
      // Use the public mutation route so clients cannot call internal functions
      // over the WebSocket. `x-vultro-notify: false` means the sync engine
      // broadcasts itself, avoiding duplicate notifications.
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
        // The broadcast re-runs the subscriptions of every connection and
        // advances the version.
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
      // Likewise use the public action route; internal actions cannot be
      // triggered from a client.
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
   * Authentication.
   *
   * Admin auth only compares the admin token or localhost; user auth sends the
   * JWT to `/internal/authenticate` for verification and replies with AuthError
   * on failure.
   */
  private async handleAuthenticate(
    connection: SyncConnection,
    message: Extract<ClientMessage, { type: "Authenticate" }>,
  ): Promise<void> {
    const latest = await this.getLatestVersion();
    let identity: unknown;

    if (message.tokenType === "Admin") {
      connection.identity = undefined;
      // With adminToken configured **only the token is accepted**; a local source
      // must not short-circuit it.
      //
      // Otherwise, behind a reverse proxy (where every socket address is
      // 127.0.0.1 and `local` is true), any client sending an empty Admin token
      // would gain system UDF access and the token would be meaningless. This
      // has been reproduced in practice. `local` only counts as trusted when no
      // token is configured at all.
      connection.allowSystem =
        this.adminToken !== undefined
          ? message.value === this.adminToken
          : connection.local === true;
      const identityVersion = Math.max(
        connection.version.identity,
        message.baseVersion + 1,
      );
      // Re-run existing subscriptions after authentication completes.
      //
      // If a client subscribed to `_system/frontend/*` **before** the Admin
      // authentication, that query ended as QueryFailed because allowSystem was
      // false, and it is not retried automatically; run it again here so such
      // connections recover after authenticating.
      //
      // Note: the official dashboard signs in first and then renders and
      // subscribes, so it normally does not hit this ordering, which means this
      // is not the cause of the Schema page loading issue (that one was the
      // double slash in the request path). This only adds protocol robustness.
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
          // The server has no auth configured: treat the connection as anonymous
          // instead of throwing AuthError at the client.
          connection.identity = undefined;
          const identityVersion = Math.max(
            connection.version.identity,
            message.baseVersion + 1,
          );
          // Re-run subscriptions after an identity change: earlier queries may
          // have run as anonymous.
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
    // Re-run subscriptions after an identity change so queries that depend on
    // ctx.auth see the new results.
    await this.refreshConnection(connection, latest, identityVersion);
  }

  // --------------------------------------------------------------------------
  // Subscription refresh and broadcast
  // --------------------------------------------------------------------------

  /**
   * Refreshes the subscriptions of all connections after a data change.
   *
   * For simplicity every query of a connection is re-run and all results are
   * sent down. The client compares results itself, so duplicate values cause no
   * errors; if this needs optimizing later, the connection could cache the last
   * JSON value and only send queries that changed.
   */
  private async broadcast(version: number): Promise<void> {
    if (version > this.latestVersion) this.latestVersion = version;
    for (const connection of [...this.connections.values()]) {
      if (!connection.connected || connection.closed) continue;
      await this.refreshConnection(connection, version);
    }
  }

  /**
   * Re-runs every subscription of one connection and sends the results.
   *
   * Two call sites:
   * - data change broadcast (`broadcast`), so every subscription gets a new snapshot;
   * - auth state change (`handleAuthenticate`), re-running subscriptions that
   *   previously ended as `QueryFailed` (for example system UDFs subscribed
   *   before authenticating).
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

    // Even without subscriptions an empty Transition must be sent to advance ts;
    // the client needs it to resolve the mutation / authentication that just
    // finished.
    await this.enqueueSend(connection, () =>
      this.sendTransition(connection, modifications, version, undefined, identityVersion),
    );
  }

  /**
   * Sends a Transition.
   *
   * This method itself runs on the send queue, so reading and updating
   * `connection.version` never interleaves with other send tasks.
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
  // Talking to the transactor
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
  // Send helpers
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
      // The peer may already have closed the connection; ignore.
    }
  }
}

/** WebSocket event data may be a string / ArrayBuffer / TypedArray. */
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
 * Whether the hostname is a loopback address.
 *
 * **Do not use this to decide "is this request trusted"**: the hostname comes
 * from the request's Host header and is forgeable (forging `Host: localhost`
 * makes `new URL(request.url).hostname` report `localhost`). This function is
 * only suitable for display / logging and other cases without security
 * consequences.
 *
 * To decide whether a connection really came from the local machine, use the
 * real remote address provided by the platform:
 * - Bun: `server.requestIP(request)?.address`;
 * - Cloudflare: a DO cannot distinguish public sources, so rely on adminToken.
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
