/**
 * Vultro DevTools: a floating overlay that shows the app's live backend traffic.
 *
 * Problem it solves: while developing, the only way to see what the client is
 * actually doing (which queries are active, how long a mutation took, what a
 * failed call returned, which log lines came from which call) is the browser's
 * Network tab, where every frame is one opaque WebSocket message.
 *
 * How it works:
 * 1. the overlay patches \`window.WebSocket\` before the app boots and records every
 *    frame in both directions;
 * 2. frames are decoded with the Convex / Vultro sync protocol (\`ModifyQuerySet\`,
 *    \`Mutation\`, \`Transition\`, \`MutationResponse\`, ...) into activity events,
 *    active subscriptions and log lines;
 * 3. everything is rendered in a shadow root, so neither the host app's CSS can
 *    break the panel nor the panel can leak styles into the app.
 *
 * This file is served by \`vultroDevTools()\` from \`@vultro/vite-plugin\` in
 * development only and is never part of a production bundle. It has no runtime
 * imports so it can be served as a single module, and the pure parts (protocol
 * decoding, the store) are exported for \`bun:test\`.
 */

// ---------------------------------------------------------------------------
// Protocol decoding
// ---------------------------------------------------------------------------

/** What one client-to-server frame asks the backend to do. */
export type ClientOp =
  | { type: "query-add"; queryId: number; path: string; args: unknown }
  | { type: "query-remove"; queryId: number }
  | {
      type: "mutation" | "action";
      requestId: number;
      path: string;
      args: unknown;
    }
  | { type: "authenticate" }
  | { type: "other"; kind: string };

/** What one server-to-client frame reports. */
export type ServerOp =
  | {
      type: "query-updated";
      queryId: number;
      value: unknown;
      logs: string[];
    }
  | { type: "query-failed"; queryId: number; error: string; logs: string[] }
  | { type: "query-removed"; queryId: number }
  | {
      type: "mutation-response" | "action-response";
      requestId: number;
      success: boolean;
      result?: unknown;
      error?: string;
      logs: string[];
    }
  | { type: "fatal-error"; message: string }
  | { type: "other"; kind: string };

/** Parse a JSON frame, returning \`undefined\` for non-JSON (binary / ping) frames. */
function parseFrame(text: string): Record<string, unknown> | undefined {
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** Stringify an arbitrary value for the UI, tolerating cycles and huge payloads. */
function preview(value: unknown, max = 120): string {
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (text === undefined) text = "undefined";
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Normalise a \`logLines\` payload; the protocol uses both \`logLines\` and \`logs\`. */
function logsOf(frame: Record<string, unknown>): string[] {
  const raw = frame.logLines ?? frame.logs;
  if (!Array.isArray(raw)) return [];
  return raw.filter((line): line is string => typeof line === "string");
}

/**
 * Decode one client-to-server frame.
 *
 * \`ModifyQuerySet\` batches several subscriptions; each \`Add\` starts a live query
 * and each \`Remove\` stops one. A frame the overlay does not understand becomes
 * \`other\` so the UI can still show "some traffic happened" without inventing
 * semantics.
 */
export function decodeClientFrame(text: string): ClientOp[] {
  const frame = parseFrame(text);
  if (!frame) return [];
  const type = typeof frame.type === "string" ? frame.type : "";
  if (type === "ModifyQuerySet") {
    const modifications = Array.isArray(frame.modifications) ? frame.modifications : [];
    const ops: ClientOp[] = [];
    for (const entry of modifications) {
      if (!entry || typeof entry !== "object") continue;
      const mod = entry as Record<string, unknown>;
      const queryId = Number(mod.queryId);
      if (!Number.isFinite(queryId)) continue;
      if (mod.type === "Add") {
        ops.push({
          type: "query-add",
          queryId,
          path: typeof mod.udfPath === "string" ? mod.udfPath : "",
          args: mod.args,
        });
      } else if (mod.type === "Remove") {
        ops.push({ type: "query-remove", queryId });
      }
    }
    return ops;
  }
  if (type === "Mutation" || type === "Action") {
    const requestId = Number(frame.requestId);
    if (!Number.isFinite(requestId)) return [{ type: "other", kind: type }];
    return [
      {
        type: type === "Mutation" ? "mutation" : "action",
        requestId,
        path: typeof frame.udfPath === "string" ? frame.udfPath : "",
        args: frame.args,
      },
    ];
  }
  if (type === "Authenticate") return [{ type: "authenticate" }];
  return [{ type: "other", kind: type || "unknown" }];
}

/** Decode one server-to-client frame (one \`Transition\` can carry several updates). */
export function decodeServerFrame(text: string): ServerOp[] {
  const frame = parseFrame(text);
  if (!frame) return [];
  const type = typeof frame.type === "string" ? frame.type : "";
  if (type === "Transition") {
    const modifications = Array.isArray(frame.modifications) ? frame.modifications : [];
    const ops: ServerOp[] = [];
    for (const entry of modifications) {
      if (!entry || typeof entry !== "object") continue;
      const mod = entry as Record<string, unknown>;
      const queryId = Number(mod.queryId);
      if (!Number.isFinite(queryId)) continue;
      if (mod.type === "QueryUpdated") {
        ops.push({
          type: "query-updated",
          queryId,
          value: mod.value,
          logs: logsOf(mod),
        });
      } else if (mod.type === "QueryFailed") {
        ops.push({
          type: "query-failed",
          queryId,
          error:
            typeof mod.errorMessage === "string"
              ? mod.errorMessage
              : preview(mod.errorMessage, 400),
          logs: logsOf(mod),
        });
      } else if (mod.type === "QueryRemoved") {
        ops.push({ type: "query-removed", queryId });
      }
    }
    return ops;
  }
  if (type === "MutationResponse" || type === "ActionResponse") {
    const requestId = Number(frame.requestId);
    if (!Number.isFinite(requestId)) return [{ type: "other", kind: type }];
    const success = frame.success === true;
    const op: ServerOp = {
      type: type === "MutationResponse" ? "mutation-response" : "action-response",
      requestId,
      success,
      logs: logsOf(frame),
      ...(success ? { result: frame.result } : {}),
      ...(success
        ? {}
        : {
            error:
              typeof frame.errorMessage === "string"
                ? frame.errorMessage
                : preview(frame.errorMessage ?? frame.result, 400),
          }),
    };
    return [op];
  }
  if (type === "FatalError") {
    return [
      {
        type: "fatal-error",
        message:
          typeof frame.error === "string" ? frame.error : preview(frame.error, 400),
      },
    ];
  }
  return [{ type: "other", kind: type || "unknown" }];
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

/** Kind of traffic, used for filters and the performance breakdown. */
export type ActivityKind = "query" | "mutation" | "action";

/** One row of the activity stream. */
export interface ActivityEvent {
  id: number;
  kind: ActivityKind | "auth";
  path: string;
  status: "pending" | "success" | "error";
  /** \`performance.now()\` based timestamp, monotonic within the page. */
  startedAt: number;
  durationMs: number | null;
  args?: unknown;
  result?: unknown;
  error?: string;
  logs: string[];
  /** Query id for subscription updates, request id for mutations / actions. */
  key: number | null;
}

/** A live query the client currently subscribes to. */
export interface Subscription {
  queryId: number;
  path: string;
  args: unknown;
  updates: number;
  lastValue: unknown;
  error: string | null;
  startedAt: number;
}

/** One captured \`console.log\` line from a function run. */
export interface LogLine {
  at: number;
  path: string;
  kind: ActivityKind | "auth";
  line: string;
}

/**
 * In-memory history of the app's backend traffic.
 *
 * Deliberately framework-free and DOM-free so it can be tested directly and so
 * the overlay can re-render from a snapshot at any time. History is capped: an
 * overlay that never forgets would grow without bound in a long dev session.
 */
export class DevToolsStore {
  /** Maximum number of activity rows / log lines kept. */
  constructor(private readonly limit = 500) {}

  private events: ActivityEvent[] = [];
  private logLines: LogLine[] = [];
  private pendingQueries = new Map<number, number>();
  private pendingRequests = new Map<number, ActivityEvent>();
  private liveQueries = new Map<number, Subscription>();
  private sequence = 0;
  /** Monotonic clock; tests replace it so durations are deterministic. */
  private clock: () => number = () => performance.now();

  /** Overridable clock (tests inject a fake one). */
  setClock(clock: () => number): void {
    this.clock = clock;
  }

  private now(): number {
    return this.clock();
  }

  /** Record one client-to-server frame. */
  recordClientFrame(text: string): void {
    for (const op of decodeClientFrame(text)) {
      if (op.type === "query-add") {
        this.pendingQueries.set(op.queryId, this.now());
        this.liveQueries.set(op.queryId, {
          queryId: op.queryId,
          path: op.path,
          args: op.args,
          updates: 0,
          lastValue: undefined,
          error: null,
          startedAt: this.now(),
        });
      } else if (op.type === "query-remove") {
        this.liveQueries.delete(op.queryId);
        this.pendingQueries.delete(op.queryId);
      } else if (op.type === "mutation" || op.type === "action") {
        const event: ActivityEvent = {
          id: ++this.sequence,
          kind: op.type,
          path: op.path,
          status: "pending",
          startedAt: this.now(),
          durationMs: null,
          args: op.args,
          logs: [],
          key: op.requestId,
        };
        this.pendingRequests.set(op.requestId, event);
        this.push(event);
      } else if (op.type === "authenticate") {
        this.push({
          id: ++this.sequence,
          kind: "auth",
          path: "Authenticate",
          status: "success",
          startedAt: this.now(),
          durationMs: null,
          logs: [],
          key: null,
        });
      }
    }
  }

  /** Record one server-to-client frame. */
  recordServerFrame(text: string): void {
    for (const op of decodeServerFrame(text)) {
      if (op.type === "query-updated" || op.type === "query-failed") {
        const subscription = this.liveQueries.get(op.queryId);
        const path = subscription?.path ?? `query #${op.queryId}`;
        if (subscription) {
          subscription.updates += 1;
          subscription.error = op.type === "query-failed" ? op.error : null;
          if (op.type === "query-updated") subscription.lastValue = op.value;
        }
        const startedAt = this.pendingQueries.get(op.queryId);
        const firstUpdate = (subscription?.updates ?? 1) === 1;
        // A subscription's first result is the request that was actually sent; later
        // updates are pushes from the server, so they are logged as new rows only
        // when they carry log lines. Otherwise a chatty query would flood the list.
        if (firstUpdate || op.logs.length > 0) {
          this.push({
            id: ++this.sequence,
            kind: "query",
            path,
            status: op.type === "query-failed" ? "error" : "success",
            startedAt: startedAt ?? this.now(),
            durationMs: startedAt === undefined ? null : this.now() - startedAt,
            result: op.type === "query-updated" ? op.value : undefined,
            ...(op.type === "query-failed" ? { error: op.error } : {}),
            logs: op.logs,
            key: op.queryId,
          });
        }
        for (const line of op.logs) {
          this.logLines.push({ at: this.now(), path, kind: "query", line });
        }
        this.trim();
        continue;
      }
      if (op.type === "query-removed") {
        this.liveQueries.delete(op.queryId);
        this.pendingQueries.delete(op.queryId);
        continue;
      }
      if (op.type === "mutation-response" || op.type === "action-response") {
        const event = this.pendingRequests.get(op.requestId);
        this.pendingRequests.delete(op.requestId);
        if (event) {
          event.status = op.success ? "success" : "error";
          event.durationMs = this.now() - event.startedAt;
          if (op.success) event.result = op.result;
          else event.error = op.error ?? "unknown error";
          event.logs = op.logs;
          for (const line of op.logs) {
            this.logLines.push({
              at: this.now(),
              path: event.path,
              kind: event.kind,
              line,
            });
          }
        }
        this.trim();
        continue;
      }
      if (op.type === "fatal-error") {
        this.push({
          id: ++this.sequence,
          kind: "query",
          path: "FatalError",
          status: "error",
          startedAt: this.now(),
          durationMs: null,
          error: op.message,
          logs: [],
          key: null,
        });
      }
    }
  }

  private push(event: ActivityEvent): void {
    this.events.push(event);
    this.trim();
  }

  private trim(): void {
    if (this.events.length > this.limit) {
      this.events = this.events.slice(this.events.length - this.limit);
    }
    if (this.logLines.length > this.limit) {
      this.logLines = this.logLines.slice(this.logLines.length - this.limit);
    }
  }

  /** Activity rows, newest first. */
  activity(): ActivityEvent[] {
    return [...this.events].reverse();
  }

  /** Live subscriptions, most recently updated last. */
  subscriptions(): Subscription[] {
    return [...this.liveQueries.values()];
  }

  /** Captured log lines, newest first. */
  logs(): LogLine[] {
    return [...this.logLines].reverse();
  }

  /**
   * Latency percentile of completed operations of one kind.
   *
   * Nearest-rank on the sorted durations — good enough for a dev overlay and it
   * needs no interpolation rules.
   */
  percentile(kind: ActivityKind, percentile: number): number | null {
    const durations = this.events
      .filter((event) => event.kind === kind && event.durationMs !== null)
      .map((event) => event.durationMs as number)
      .sort((a, b) => a - b);
    if (durations.length === 0) return null;
    const rank = Math.ceil((percentile / 100) * durations.length);
    return durations[Math.min(durations.length - 1, Math.max(0, rank - 1))] ?? null;
  }

  /** Slowest completed operations, slowest first. */
  slowest(limit = 5): ActivityEvent[] {
    return this.events
      .filter((event) => event.durationMs !== null)
      .sort((a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0))
      .slice(0, limit);
  }

  /** Counts per kind, used for the tab badges. */
  counts(): Record<ActivityKind, number> {
    const counts: Record<ActivityKind, number> = { query: 0, mutation: 0, action: 0 };
    for (const event of this.events) {
      if (event.kind !== "auth") counts[event.kind] += 1;
    }
    return counts;
  }

  /** Drop all history; live subscriptions stay because the client still holds them. */
  clear(): void {
    this.events = [];
    this.logLines = [];
    this.pendingRequests.clear();
    this.pendingQueries.clear();
  }
}

// ---------------------------------------------------------------------------
// WebSocket observation
// ---------------------------------------------------------------------------

/** Where the overlay docks; mirrors the Vite plugin option. */
export type DevToolsPosition = "bottom-right" | "bottom-left" | "top-right" | "top-left";

/**
 * Patch \`window.WebSocket\` so every frame is reported to \`onFrame\`.
 *
 * The wrapper must stay transparent: the app's client checks readyState constants,
 * calls \`instanceof\`, and passes subprotocols, so the statics and the prototype are
 * copied onto the wrapper instead of using a subclass (subclassing native
 * WebSocket is not reliable across browsers).
 */
export function observeWebSockets(
  onFrame: (direction: "in" | "out", text: string) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const Native = window.WebSocket;
  if (!Native) return () => {};
  const Wrapped = function (
    this: unknown,
    url: string | URL,
    protocols?: string | string[],
  ): WebSocket {
    const socket = protocols === undefined ? new Native(url) : new Native(url, protocols);
    const send = socket.send.bind(socket);
    // `WebSocket.send` accepts string, Blob, ArrayBuffer and views; the overload
    // signature only checks one of those, so the argument is forwarded as-is.
    socket.send = (data: never) => {
      if (typeof data === "string") onFrame("out", data);
      return send(data);
    };
    socket.addEventListener("message", (event: MessageEvent) => {
      if (typeof event.data === "string") onFrame("in", event.data);
    });
    return socket;
  } as unknown as typeof WebSocket;
  Object.assign(Wrapped, {
    CONNECTING: Native.CONNECTING,
    OPEN: Native.OPEN,
    CLOSING: Native.CLOSING,
    CLOSED: Native.CLOSED,
  });
  Wrapped.prototype = Native.prototype;
  window.WebSocket = Wrapped;
  return () => {
    window.WebSocket = Native;
  };
}

// ---------------------------------------------------------------------------
// Overlay UI
// ---------------------------------------------------------------------------

/**
 * Styles of the overlay, in its own shadow root.
 *
 * The values follow the repository DESIGN.md palette (cream canvas, near-black
 * ink, hairline borders, 4px radius, mono type). They are spelled out instead of
 * using the host app's CSS variables because the overlay is injected into
 * arbitrary applications whose theme it must not depend on.
 */
const STYLES = `
:host { all: initial; }
* { box-sizing: border-box; }
.root {
  --canvas: #fdfcfc; --ink: #201d1d; --mute: #646262; --ash: #9a9898;
  --soft: #f8f7f7; --card: #f1eeee; --hairline: rgba(15,0,0,0.12);
  --accent: #007aff; --danger: #ff3b30; --warning: #ff9f0a; --success: #30d158;
  --mono: "Berkeley Mono", ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace;
  font-family: var(--mono);
  font-size: 12px;
  color: var(--ink);
}
@media (prefers-color-scheme: dark) {
  .root {
    --canvas: #161414; --ink: #f4f2f2; --mute: #a5a2a2; --ash: #7c7979;
    --soft: #1e1b1b; --card: #262323; --hairline: rgba(255,255,255,0.14);
  }
}
.launch {
  position: fixed; z-index: 2147483000;
  display: flex; align-items: center; gap: 6px;
  height: 30px; padding: 0 10px;
  border: 1px solid var(--hairline); border-radius: 4px;
  background: var(--canvas); color: var(--ink);
  font: inherit; cursor: pointer;
}
.launch:hover { background: var(--card); }
.launch .dot { width: 6px; height: 6px; border-radius: 999px; background: var(--success); }
.launch .dot.idle { background: var(--ash); }
.bottom-right { right: 16px; bottom: 16px; }
.bottom-left { left: 16px; bottom: 16px; }
.top-right { right: 16px; top: 16px; }
.top-left { left: 16px; top: 16px; }
.panel {
  position: fixed; z-index: 2147483000;
  display: flex; flex-direction: column;
  width: min(920px, calc(100vw - 32px));
  height: min(560px, calc(100vh - 32px));
  border: 1px solid var(--hairline); border-radius: 4px;
  background: var(--canvas); color: var(--ink);
  overflow: hidden;
}
.header {
  display: flex; align-items: center; gap: 8px;
  padding: 8px 10px; border-bottom: 1px solid var(--hairline);
}
.title { font-weight: 600; letter-spacing: 0.02em; }
.tabs { display: flex; gap: 2px; margin-left: 8px; }
.tab {
  border: 0; background: transparent; color: var(--mute);
  font: inherit; padding: 4px 8px; border-radius: 4px; cursor: pointer;
}
.tab:hover { background: var(--soft); color: var(--ink); }
.tab[data-active="true"] { background: var(--card); color: var(--ink); }
.spacer { flex: 1; }
.action {
  border: 1px solid var(--hairline); background: var(--canvas); color: var(--ink);
  font: inherit; padding: 3px 8px; border-radius: 4px; cursor: pointer;
}
.action:hover { background: var(--soft); }
.toolbar {
  display: flex; align-items: center; gap: 6px; padding: 6px 10px;
  border-bottom: 1px solid var(--hairline);
}
.chip {
  border: 1px solid transparent; background: transparent; color: var(--mute);
  font: inherit; padding: 3px 8px; border-radius: 4px; cursor: pointer;
}
.chip[data-active="true"] { border-color: var(--hairline); color: var(--ink); }
.search {
  flex: 1; min-width: 80px; height: 24px; padding: 0 8px;
  border: 1px solid var(--hairline); border-radius: 4px;
  background: var(--soft); color: var(--ink); font: inherit;
}
.body { display: flex; flex: 1; min-height: 0; }
.list { flex: 1; min-width: 0; overflow: auto; }
.list.with-detail { flex: 0 0 46%; border-right: 1px solid var(--hairline); }
.row {
  display: grid; grid-template-columns: 78px 66px 1fr 64px;
  gap: 8px; align-items: center;
  padding: 4px 10px; border-bottom: 1px solid var(--hairline);
  cursor: pointer;
}
.row:hover { background: var(--soft); }
.row[data-selected="true"] { background: var(--card); }
.row .time { color: var(--ash); font-size: 10px; }
.row .path { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.row .duration { text-align: right; color: var(--mute); font-size: 10px; }
.badge { font-size: 10px; padding: 1px 5px; border-radius: 4px; border: 1px solid var(--hairline); text-align: center; }
.badge.query { color: var(--accent); }
.badge.mutation { color: var(--warning); }
.badge.action { color: var(--success); }
.badge.auth { color: var(--mute); }
.status-error { color: var(--danger); }
.status-pending { color: var(--ash); }
.detail { flex: 1; min-width: 0; overflow: auto; padding: 10px; display: flex; flex-direction: column; gap: 10px; }
.section { display: flex; flex-direction: column; gap: 4px; }
.section h4 { margin: 0; font-size: 10px; font-weight: 600; color: var(--mute); text-transform: uppercase; letter-spacing: 0.06em; }
.section pre {
  margin: 0; padding: 8px; border: 1px solid var(--hairline); border-radius: 4px;
  background: var(--soft); white-space: pre-wrap; word-break: break-word;
  font: inherit; max-height: 200px; overflow: auto;
}
.empty { padding: 24px 10px; color: var(--mute); text-align: center; }
.metric { display: grid; grid-template-columns: 90px repeat(4, 1fr); gap: 8px; padding: 4px 10px; border-bottom: 1px solid var(--hairline); }
.metric.header-row { color: var(--mute); font-size: 10px; text-transform: uppercase; }
/* Phones: the header cannot fit the title + four tabs + actions, so the title
   goes away, the tabs scroll and the list/detail stack vertically. */
@media (max-width: 640px) {
  .title { display: none; }
  .header, .tabs { min-width: 0; }
  .tabs { flex: 1; margin-left: 0; overflow-x: auto; }
  .tab { white-space: nowrap; }
  .row { grid-template-columns: 64px 56px 1fr 52px; gap: 6px; }
  .body { flex-direction: column; }
  .list.with-detail { flex: 0 0 42%; border-right: 0; border-bottom: 1px solid var(--hairline); }
}
`;

/** Timestamp with milliseconds; the precision a dev tool needs. */
function timeOf(at: number): string {
  const date = new Date(performance.timeOrigin + at);
  const pad = (value: number, size = 2) => String(value).padStart(size, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(
    date.getMilliseconds(),
    3,
  )}`;
}

/** Duration formatting shared by the list and the performance table. */
function durationOf(ms: number | null): string {
  if (ms === null) return "—";
  return ms < 10 ? `${ms.toFixed(1)}ms` : `${Math.round(ms)}ms`;
}

/** Small DOM builder: tag + class + text, children flattened. */
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  children?: Array<Node | string | null | undefined> | string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (typeof children === "string") node.textContent = children;
  else if (Array.isArray(children)) {
    for (const child of children) {
      if (child === null || child === undefined) continue;
      node.append(typeof child === "string" ? document.createTextNode(child) : child);
    }
  }
  return node;
}

/**
 * Mount the overlay and start recording traffic.
 *
 * Called automatically when the plugin injects this module (development only) and
 * available for manual use as `initDevTools({ position })`. Returns a cleanup
 * function that removes the DOM and restores `window.WebSocket`.
 */
export function initDevTools(options: { position?: DevToolsPosition } = {}): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return () => {};
  }
  const position = options.position ?? "bottom-right";
  const store = new DevToolsStore();
  const unsubscribe = observeWebSockets((direction, text) => {
    if (direction === "out") store.recordClientFrame(text);
    else store.recordServerFrame(text);
    schedule();
  });

  const host = document.createElement("div");
  host.id = "vultro-devtools";
  const shadow = host.attachShadow({ mode: "open" });
  shadow.append(el("style", undefined, STYLES));

  const root = el("div", "root");
  shadow.append(root);

  let open = false;
  let tab: "activity" | "subscriptions" | "performance" | "logs" = "activity";
  let filter: "all" | ActivityKind | "error" = "all";
  let search = "";
  let selectedId: number | null = null;
  let frame = 0;

  const launch = el("button", `launch ${position}`);
  launch.type = "button";
  launch.title = "Vultro DevTools (Ctrl/Cmd+Shift+D)";
  const dot = el("span", "dot idle");
  launch.append(dot, el("span", undefined, "Vultro"));

  const panel = el("div", `panel ${position}`);
  panel.hidden = true;
  root.append(launch, panel);

  /** Batched re-render: frames can arrive dozens of times per second. */
  function schedule(): void {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      render();
    });
  }

  function toggle(next: boolean): void {
    open = next;
    panel.hidden = !open;
    launch.hidden = open;
    if (open) render();
  }

  /** Filter + search predicate for the activity tab. */
  function matches(event: ActivityEvent): boolean {
    if (filter === "error" && event.status !== "error") return false;
    if (filter !== "all" && filter !== "error" && event.kind !== filter) return false;
    if (!search) return true;
    const needle = search.toLowerCase();
    return (
      event.path.toLowerCase().includes(needle) ||
      preview(event.args, 2000).toLowerCase().includes(needle) ||
      preview(event.result, 2000).toLowerCase().includes(needle) ||
      (event.error ?? "").toLowerCase().includes(needle) ||
      event.logs.some((line) => line.toLowerCase().includes(needle))
    );
  }

  function renderHeader(): HTMLElement {
    const header = el("div", "header");
    header.append(el("span", "title", "Vultro DevTools"));
    const tabs = el("div", "tabs");
    const entries: Array<[typeof tab, string]> = [
      ["activity", "Activity"],
      ["subscriptions", "Subscriptions"],
      ["performance", "Performance"],
      ["logs", "Logs"],
    ];
    for (const [value, label] of entries) {
      const button = el("button", "tab", label);
      button.type = "button";
      button.dataset.active = String(tab === value);
      button.addEventListener("click", () => {
        tab = value;
        render();
      });
      tabs.append(button);
    }
    header.append(tabs, el("span", "spacer"));
    const clear = el("button", "action", "Clear");
    clear.type = "button";
    clear.addEventListener("click", () => {
      store.clear();
      selectedId = null;
      render();
    });
    const close = el("button", "action", "Close");
    close.type = "button";
    close.addEventListener("click", () => toggle(false));
    header.append(clear, close);
    return header;
  }

  function renderDetail(event: ActivityEvent): HTMLElement {
    const detail = el("div", "detail");
    const section = (title: string, value: unknown) => {
      if (value === undefined) return;
      const wrapper = el("div", "section");
      wrapper.append(el("h4", undefined, title));
      const body = typeof value === "string" ? value : JSON.stringify(value, null, 2);
      wrapper.append(el("pre", undefined, body));
      detail.append(wrapper);
    };
    section("Path", event.path);
    section("Args", event.args);
    if (event.error !== undefined) section("Error", event.error);
    section("Result", event.result);
    if (event.logs.length > 0) section("Logs", event.logs.join("\n"));
    return detail;
  }

  function renderActivity(): HTMLElement {
    const body = el("div", "body");
    const events = store.activity().filter(matches);
    const list = el("div", `list${selectedId === null ? "" : " with-detail"}`);
    if (events.length === 0) {
      list.append(el("div", "empty", "No backend traffic yet. Run a query or mutation."));
    }
    for (const event of events) {
      const row = el("div", "row");
      row.dataset.selected = String(selectedId === event.id);
      row.append(
        el("span", "time", timeOf(event.startedAt)),
        el("span", `badge ${event.kind}`, event.kind),
        el("span", `path${event.status === "error" ? " status-error" : ""}`, event.path),
        el(
          "span",
          `duration${event.status === "pending" ? " status-pending" : ""}`,
          durationOf(event.durationMs),
        ),
      );
      row.addEventListener("click", () => {
        selectedId = selectedId === event.id ? null : event.id;
        render();
      });
      list.append(row);
    }
    body.append(list);
    const selected = events.find((event) => event.id === selectedId);
    if (selected) body.append(renderDetail(selected));
    return body;
  }

  function renderSubscriptions(): HTMLElement {
    const body = el("div", "body");
    const list = el("div", "list");
    const subscriptions = store.subscriptions();
    if (subscriptions.length === 0) {
      list.append(el("div", "empty", "No active subscriptions."));
    }
    for (const subscription of subscriptions) {
      const row = el("div", "row");
      row.append(
        el("span", "time", `#${subscription.queryId}`),
        el(
          "span",
          `badge query${subscription.error ? " status-error" : ""}`,
          subscription.error ? "failed" : "live",
        ),
        el("span", "path", subscription.path),
        el("span", "duration", `×${subscription.updates}`),
      );
      list.append(row);
      list.append(
        el("pre", undefined, JSON.stringify(subscription.lastValue ?? null, null, 2)),
      );
    }
    body.append(list);
    return body;
  }

  function renderPerformance(): HTMLElement {
    const body = el("div", "body");
    const list = el("div", "list");
    const head = el("div", "metric header-row");
    head.append(
      el("span", undefined, "kind"),
      el("span", undefined, "p50"),
      el("span", undefined, "p95"),
      el("span", undefined, "p99"),
      el("span", undefined, "count"),
    );
    list.append(head);
    for (const kind of ["query", "mutation", "action"] as ActivityKind[]) {
      const row = el("div", "metric");
      row.append(
        el("span", undefined, kind),
        el("span", undefined, durationOf(store.percentile(kind, 50))),
        el("span", undefined, durationOf(store.percentile(kind, 95))),
        el("span", undefined, durationOf(store.percentile(kind, 99))),
        el("span", undefined, String(store.counts()[kind])),
      );
      list.append(row);
    }
    list.append(el("h4", "metric header-row", "Slowest"));
    const slowest = store.slowest(8);
    if (slowest.length === 0) list.append(el("div", "empty", "Nothing completed yet."));
    for (const event of slowest) {
      const row = el("div", "row");
      row.append(
        el("span", "time", timeOf(event.startedAt)),
        el("span", `badge ${event.kind}`, event.kind),
        el("span", "path", event.path),
        el("span", "duration", durationOf(event.durationMs)),
      );
      row.addEventListener("click", () => {
        tab = "activity";
        selectedId = event.id;
        render();
      });
      list.append(row);
    }
    body.append(list);
    return body;
  }

  function renderLogs(): HTMLElement {
    const body = el("div", "body");
    const list = el("div", "list");
    const logs = store.logs().filter((entry) => {
      if (!search) return true;
      const needle = search.toLowerCase();
      return (
        entry.line.toLowerCase().includes(needle) ||
        entry.path.toLowerCase().includes(needle)
      );
    });
    if (logs.length === 0) list.append(el("div", "empty", "No log lines captured."));
    for (const entry of logs) {
      const row = el("div", "row");
      row.append(
        el("span", "time", timeOf(entry.at)),
        el("span", `badge ${entry.kind}`, entry.kind),
        el("span", "path", `${entry.path} · ${entry.line}`),
        el("span", "duration", ""),
      );
      list.append(row);
    }
    body.append(list);
    return body;
  }

  function render(): void {
    panel.replaceChildren();
    panel.append(renderHeader());
    if (tab === "activity") {
      const toolbar = el("div", "toolbar");
      const filters: Array<["all" | ActivityKind | "error", string]> = [
        ["all", "All"],
        ["query", "Query"],
        ["mutation", "Mutation"],
        ["action", "Action"],
        ["error", "Errors"],
      ];
      for (const [value, label] of filters) {
        const chip = el("button", "chip", label);
        chip.type = "button";
        chip.dataset.active = String(filter === value);
        chip.addEventListener("click", () => {
          filter = value;
          render();
        });
        toolbar.append(chip);
      }
      const input = el("input", "search");
      input.type = "search";
      input.placeholder = "Search path, args, results, errors, logs (Ctrl/Cmd+K)";
      input.value = search;
      input.addEventListener("input", () => {
        search = input.value;
        render();
      });
      toolbar.append(input);
      panel.append(toolbar);
      panel.append(renderActivity());
    } else if (tab === "subscriptions") {
      panel.append(renderSubscriptions());
    } else if (tab === "performance") {
      panel.append(renderPerformance());
    } else {
      panel.append(renderLogs());
    }
    const counts = store.counts();
    dot.className =
      counts.query + counts.mutation + counts.action > 0 ? "dot" : "dot idle";
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (
      (event.metaKey || event.ctrlKey) &&
      event.shiftKey &&
      event.key.toLowerCase() === "d"
    ) {
      event.preventDefault();
      toggle(!open);
    }
  }

  launch.addEventListener("click", () => toggle(true));
  window.addEventListener("keydown", onKeyDown);
  document.documentElement.append(host);
  render();

  return () => {
    window.removeEventListener("keydown", onKeyDown);
    if (frame) cancelAnimationFrame(frame);
    unsubscribe();
    host.remove();
  };
}

// The plugin injects this module in development only, so mounting on import is the
// zero-config path; the docking position arrives as a query param on the module URL.
if (typeof window !== "undefined" && typeof document !== "undefined") {
  const positions: DevToolsPosition[] = [
    "bottom-right",
    "bottom-left",
    "top-right",
    "top-left",
  ];
  const requested = new URL(import.meta.url).searchParams.get("position");
  const position = positions.includes(requested as DevToolsPosition)
    ? (requested as DevToolsPosition)
    : "bottom-right";
  initDevTools({ position });
}
