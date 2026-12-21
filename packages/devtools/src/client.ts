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
 * development only and is never part of a production bundle. Vite serves the
 * overlay and its local message catalog without any runtime library dependencies.
 */
import {
  devToolsMessages,
  resolveDevToolsLocale,
  type DevToolsLocale,
  type DevToolsMessages,
} from "./i18n.ts";

/** 手动挂载时可传入的界面语言。 */
export type { DevToolsLocale } from "./i18n.ts";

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
  /** Handshake frames: socket opened, admin key sent. */
  | { type: "connect"; kind: "Connect" | "Authenticate" }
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
  if (type === "Connect" || type === "Authenticate") {
    return [{ type: "connect", kind: type }];
  }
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
export type ActivityKind = "query" | "mutation" | "action" | "connect";

/** One row of the activity stream. */
export interface ActivityEvent {
  id: number;
  kind: ActivityKind;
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
  /**
   * `request` for a call the client sent, `update` for a server push of an existing
   * live query. A mutation that triggers a live query re-runs shows up as a
   * `query` row with `update`, which is what makes "why did this re-render?" visible.
   */
  trigger: "request" | "update";
  /** How many results this subscription has received so far (1-based). */
  updates?: number;
  /** Size of the payload this row returned, in bytes (the official `↓525B` column). */
  bytes?: number;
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
  /** When the last result arrived; null before the first one. */
  lastAt: number | null;
}

/** One captured \`console.log\` line from a function run. */
export type LogLevel = "LOG" | "DEBUG" | "INFO" | "WARN" | "ERROR";

/** One saved point in time, used by the Settings "Time travel" section. */
export interface Snapshot {
  id: number;
  /** Epoch milliseconds when it was saved. */
  at: number;
  /** Short description, currently the row count. */
  label: string;
  /** Events with epoch timestamps, ready to be exported or restored. */
  events: ActivityEvent[];
  logs: LogLine[];
}

export interface LogLine {
  at: number;
  path: string;
  kind: ActivityKind;
  /** Level parsed from the protocol's `[LEVEL] message` prefix. */
  level: LogLevel;
  /** The message without the level prefix. */
  line: string;
}

/** Split the protocol's `[WARN] message` form into a level and a message. */
export function parseLogLine(line: string): { level: LogLevel; message: string } {
  const match = /^\[(LOG|DEBUG|INFO|WARN|ERROR)\]\s?([\s\S]*)$/.exec(line);
  if (!match) return { level: "LOG", message: line };
  return { level: match[1] as LogLevel, message: match[2] ?? "" };
}

/** User-tunable behaviour of the overlay, persisted in localStorage. */
export interface DevToolsSettings {
  /** Drop incoming frames instead of recording them (a "freeze" for reading). */
  paused: boolean;
  /** Keep history in localStorage, so a reload does not start from zero. */
  persistEvents: boolean;
  /** Rows kept in memory (and persisted). */
  maxEvents: number;
  /** Record the log lines functions print. */
  captureLogs: boolean;
  /** Pause automatically on the first error, to inspect it. */
  autoPauseOnError: boolean;
  /** Simulated delivery latency in ms (0 disables it). */
  latencyMs: number;
  /** Random ± jitter added to the simulated latency, in ms. */
  jitterMs: number;
}

/** Initial settings; the overlay treats this as "record everything, no simulation". */
export const DEFAULT_SETTINGS: DevToolsSettings = {
  paused: false,
  persistEvents: true,
  maxEvents: 1000,
  captureLogs: true,
  autoPauseOnError: false,
  latencyMs: 0,
  jitterMs: 0,
};

/** localStorage keys; prefixed so they cannot collide with the host app's data. */
const SETTINGS_STORAGE_KEY = "vultro-devtools:settings";
const EVENTS_STORAGE_KEY = "vultro-devtools:events";
/** 独立持久化界面语言，导入调试会话时不会覆盖本机偏好。 */
const LOCALE_STORAGE_KEY = "vultro-devtools:locale";
/** Saved time-travel snapshots (newest first, at most ten). */
const SNAPSHOTS_STORAGE_KEY = "vultro-devtools:snapshots";
/**
 * Version of the persisted history format.
 *
 * The timestamps changed from page-relative to epoch milliseconds once; bumping this
 * discards old entries instead of rendering them at a nonsense clock.
 */
const EVENTS_STORAGE_VERSION = 1;

/** Read one localStorage key, tolerating private mode and corrupt JSON. */
function readStorage(key: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** Write one localStorage key; failures are ignored (the overlay is a convenience). */
function writeStorage(key: string, value: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Unwritable / quota exceeded: keep working in memory.
  }
}

/** Top-left corner of the floating overlay, in viewport pixels. */
export interface DevToolsAnchor {
  x: number;
  y: number;
}

/** Gap kept between the overlay and the viewport edges when dragged / clamped. */
const ANCHOR_MARGIN = 8;

/** localStorage key of the dragged position (per browser, like the settings). */
const ANCHOR_STORAGE_KEY = "vultro-devtools:anchor";

const PANEL_SIZE_STORAGE_KEY = "vultro-devtools:panel-size";

type PanelSize = { width: number; height: number };

/** 限制面板大小；窄视口下最小尺寸也不能超过可用空间。 */
export function clampPanelSize(
  size: PanelSize,
  viewportWidth: number,
  viewportHeight: number,
): PanelSize {
  const width = Math.max(1, viewportWidth - 32);
  const height = Math.max(1, viewportHeight - 32);
  return {
    width: Math.min(width, Math.max(420, size.width)),
    height: Math.min(height, Math.max(280, size.height)),
  };
}

function readPanelSize(): PanelSize | null {
  try {
    const size = JSON.parse(
      readStorage(PANEL_SIZE_STORAGE_KEY) ?? "null",
    ) as PanelSize | null;
    return size && Number.isFinite(size.width) && Number.isFinite(size.height)
      ? size
      : null;
  } catch {
    return null;
  }
}

/**
 * Clamp a dragged anchor so the element always stays on screen.
 *
 * Pure and exported for tests: dragging and the resize handler both rely on it, and
 * the interesting cases (negative coordinates, a window smaller than the panel) are
 * not fun to reproduce by hand.
 */
export function clampAnchor(
  anchor: DevToolsAnchor,
  viewportWidth: number,
  viewportHeight: number,
  width: number,
  height: number,
  margin = ANCHOR_MARGIN,
): DevToolsAnchor {
  const maxX = Math.max(margin, viewportWidth - width - margin);
  const maxY = Math.max(margin, viewportHeight - height - margin);
  return {
    x: Math.min(Math.max(anchor.x, margin), maxX),
    y: Math.min(Math.max(anchor.y, margin), maxY),
  };
}

/** Which floating element an anchor belongs to. */
type AnchorKind = "launch" | "panel";

/** localStorage key of one element's dragged position. */
function anchorKey(kind: AnchorKind): string {
  return `${ANCHOR_STORAGE_KEY}:${kind}`;
}

/** Read one element's dragged position; `null` means "use the corner from the option". */
function readAnchor(kind: AnchorKind): DevToolsAnchor | null {
  const raw =
    readStorage(anchorKey(kind)) ??
    // The first version stored a single shared position; it now belongs to the panel.
    (kind === "panel" ? readStorage(ANCHOR_STORAGE_KEY) : null);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<DevToolsAnchor>;
    if (typeof parsed.x !== "number" || typeof parsed.y !== "number") return null;
    return { x: parsed.x, y: parsed.y };
  } catch {
    return null;
  }
}

/** Persist (or clear, with `null`) one element's dragged position. */
function writeAnchor(kind: AnchorKind, anchor: DevToolsAnchor | null): void {
  if (!anchor) {
    try {
      window.localStorage.removeItem(anchorKey(kind));
      if (kind === "panel") window.localStorage.removeItem(ANCHOR_STORAGE_KEY);
    } catch {
      // Ignore an unwritable storage.
    }
    return;
  }
  writeStorage(anchorKey(kind), JSON.stringify(anchor));
}
/** Byte size of a payload as JSON, for the `↓525B` column. */
function payloadSize(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  try {
    return new TextEncoder().encode(JSON.stringify(value) ?? "").length;
  } catch {
    return undefined;
  }
}
/**
 * In-memory history of the app's backend traffic.
 *
 * Deliberately framework-free and DOM-free so it can be tested directly and so
 * the overlay can re-render from a snapshot at any time. History is capped: an
 * overlay that never forgets would grow without bound in a long dev session.
 */
export class DevToolsStore {
  /**
   * @param config a bare number keeps the old "history cap" shorthand; an object
   * overrides individual settings (tests and the overlay both use this).
   */
  constructor(config: number | Partial<DevToolsSettings> = {}) {
    this.settings =
      typeof config === "number"
        ? { ...DEFAULT_SETTINGS, maxEvents: config }
        : { ...DEFAULT_SETTINGS, ...config };
  }

  private settings: DevToolsSettings;
  /** Debounce handle of the localStorage write. */
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private events: ActivityEvent[] = [];
  private logLines: LogLine[] = [];
  /** Pending "subscribed" rows, reconciled by the first result of each query id. */
  private pendingQueries = new Map<string, ActivityEvent>();
  private pendingRequests = new Map<string, ActivityEvent>();
  private liveQueries = new Map<string, Subscription>();
  /** When each live query last produced a result, for the "since previous" column. */
  private lastUpdateAt = new Map<string, number>();
  private sequence = 0;
  /** Monotonic clock; tests replace it so durations are deterministic. */
  private clock: () => number = () => performance.now();

  /** Overridable clock (tests inject a fake one). */
  setClock(clock: () => number): void {
    this.clock = clock;
  }

  /** Current settings (read by the UI and by the latency simulation). */
  getSettings(): DevToolsSettings {
    return { ...this.settings };
  }

  /**
   * Change one or more settings.
   *
   * `maxEvents` re-trims immediately, pausing/unpausing only affects future
   * frames, and everything is written to localStorage so a reload keeps the
   * developer's choices.
   */
  updateSettings(patch: Partial<DevToolsSettings>): void {
    this.settings = { ...this.settings, ...patch };
    // Guard against a zero/negative cap typed into the settings field.
    this.settings.maxEvents = Math.max(50, Math.round(this.settings.maxEvents));
    this.settings.latencyMs = Math.max(0, Math.round(this.settings.latencyMs));
    this.settings.jitterMs = Math.max(0, Math.round(this.settings.jitterMs));
    this.trim();
    writeStorage(SETTINGS_STORAGE_KEY, JSON.stringify(this.settings));
    if (!this.settings.persistEvents) this.clearPersisted();
  }

  /** Load settings from localStorage over the defaults. */
  loadSettings(): void {
    const raw = readStorage(SETTINGS_STORAGE_KEY);
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as Partial<DevToolsSettings>;
      this.settings = { ...this.settings, ...parsed };
    } catch {
      // A corrupt entry only means "start from the defaults".
    }
  }

  /** Delay applied to one simulated frame delivery (0 when the feature is off). */
  simulatedDelay(): number {
    const { latencyMs, jitterMs } = this.settings;
    if (latencyMs <= 0) return 0;
    const jitter = jitterMs > 0 ? (Math.random() * 2 - 1) * jitterMs : 0;
    return Math.max(0, Math.round(latencyMs + jitter));
  }

  /**
   * Restore the persisted history.
   *
   * Only the display rows and log lines are restored; live-subscription state is
   * rebuilt by the client's own handshake, so replaying it would be wrong.
   */
  restoreEvents(): void {
    if (!this.settings.persistEvents) return;
    const raw = readStorage(EVENTS_STORAGE_KEY);
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as {
        version?: number;
        events?: ActivityEvent[];
        logs?: LogLine[];
      };
      if (parsed.version !== EVENTS_STORAGE_VERSION) {
        this.clearPersisted();
        return;
      }
      /*
       * `startedAt` / `at` are `performance.now()` values, whose origin is the page
       * load: a value stored by an earlier page would render as a nonsense clock once
       * loaded again. They are stored as epoch milliseconds and converted back here,
       * so restored rows keep their real timestamps and line up with live ones.
       */
      const origin = typeof performance === "undefined" ? 0 : performance.timeOrigin;
      const fromEpoch = (value: number) => value - origin;
      this.events = Array.isArray(parsed.events)
        ? parsed.events
            .slice(-this.limit)
            .map((event) => ({ ...event, startedAt: fromEpoch(event.startedAt) }))
        : [];
      this.logLines = Array.isArray(parsed.logs)
        ? parsed.logs
            .slice(-this.limit)
            .map((line) => ({ ...line, at: fromEpoch(line.at) }))
        : [];
      this.sequence = this.events.reduce((max, event) => Math.max(max, event.id), 0);
    } catch {
      // Ignore a corrupt history.
    }
  }

  /** Write the history to localStorage (debounced by {@link schedulePersist}). */
  persistEvents(): void {
    if (!this.settings.persistEvents) return;
    // Store absolute times (see `restoreEvents`), never page-relative ones.
    const origin = typeof performance === "undefined" ? 0 : performance.timeOrigin;
    const toEpoch = (value: number) => value + origin;
    writeStorage(
      EVENTS_STORAGE_KEY,
      JSON.stringify({
        version: EVENTS_STORAGE_VERSION,
        events: this.events.map((event) => ({
          ...event,
          startedAt: toEpoch(event.startedAt),
        })),
        logs: this.logLines.map((line) => ({ ...line, at: toEpoch(line.at) })),
      }),
    );
  }
  private clearPersisted(): void {
    writeStorage(EVENTS_STORAGE_KEY, "[]");
  }

  /**
   * Debounce persistence: frames arrive in bursts, and serialising the whole
   * history on every frame would cost more than the overlay is worth.
   */
  private schedulePersist(): void {
    if (!this.settings.persistEvents || this.persistTimer !== null) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.persistEvents();
    }, 500);
  }

  /** Rows kept, from the settings. */
  get limit(): number {
    return this.settings.maxEvents;
  }

  private now(): number {
    return this.clock();
  }

  /** 每个连接内的 queryId / requestId 独立，避免两个 socket 互相覆盖。 */
  private key(connectionId: number, id: number): string {
    return connectionId + ":" + id;
  }

  /** Record one client-to-server frame. */
  recordClientFrame(text: string, connectionId = 0): void {
    // Pausing drops frames instead of hiding them afterwards: what arrives while
    // frozen is not what the developer wants to inspect.
    if (this.settings.paused) return;
    for (const op of decodeClientFrame(text)) {
      if (op.type === "query-add") {
        /*
         * A subscription is one event, like the official overlay: it starts as a
         * pending row and is reconciled by the first result, so the Activity list shows
         * "subscribed → first result" instead of only the results. Query ids are kept
         * separate (no dedupe by path/args): the Subscriptions tab must report exactly
         * what the client holds.
         */
        const queryKey = this.key(connectionId, op.queryId);
        this.liveQueries.set(queryKey, {
          queryId: op.queryId,
          path: op.path,
          args: op.args,
          updates: 0,
          lastValue: undefined,
          error: null,
          startedAt: this.now(),
          lastAt: null,
        });
        const pending: ActivityEvent = {
          id: ++this.sequence,
          kind: "query",
          path: op.path,
          status: "pending",
          startedAt: this.now(),
          durationMs: null,
          args: op.args,
          logs: [],
          key: op.queryId,
          trigger: "request",
        };
        this.pendingQueries.set(queryKey, pending);
        this.push(pending);
      } else if (op.type === "query-remove") {
        const queryKey = this.key(connectionId, op.queryId);
        this.liveQueries.delete(queryKey);
        this.pendingQueries.delete(queryKey);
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
          trigger: "request",
        };
        this.pendingRequests.set(this.key(connectionId, op.requestId), event);
        this.push(event);
      } else if (op.type === "connect") {
        /*
         * A handshake means a new socket: the client re-sends every `ModifyQuerySet`
         * it needs, so anything recorded from the previous connection would be stale.
         * Clearing here keeps "ACTIVE" equal to what the app really holds.
         */
        if (op.kind === "Connect") {
          // 只清空发生重连的连接，不能影响其它 socket 的订阅。
          this.disconnect(connectionId);
        }
        this.push({
          id: ++this.sequence,
          kind: "connect",
          path: op.kind,
          status: "success",
          startedAt: this.now(),
          durationMs: null,
          logs: [],
          key: null,
          trigger: "request",
          bytes: text.length,
        });
        this.schedulePersist();
      }
    }
  }

  /** Record one server-to-client frame. */
  recordServerFrame(text: string, connectionId = 0): void {
    if (this.settings.paused) return;
    for (const op of decodeServerFrame(text)) {
      if (op.type === "query-updated" || op.type === "query-failed") {
        const queryKey = this.key(connectionId, op.queryId);
        const subscription = this.liveQueries.get(queryKey);
        const path = subscription?.path ?? `query #${op.queryId}`;
        if (subscription) {
          subscription.updates += 1;
          subscription.error = op.type === "query-failed" ? op.error : null;
          if (op.type === "query-updated") subscription.lastValue = op.value;
        }
        const now = this.now();
        const previousAt = this.lastUpdateAt.get(queryKey);
        this.lastUpdateAt.set(queryKey, now);
        if (subscription) subscription.lastAt = now;
        const logs = this.settings.captureLogs ? op.logs : [];
        /*
         * The first result completes the pending "subscribed" row instead of adding a
         * second one: the official overlay reconciles the same way, so a subscription
         * shows up once with its first result, and only later pushes become `update`
         * rows.
         */
        const pending = this.pendingQueries.get(queryKey);
        if (pending) {
          this.pendingQueries.delete(queryKey);
          pending.status = op.type === "query-failed" ? "error" : "success";
          pending.durationMs = now - pending.startedAt;
          pending.logs = logs;
          pending.trigger = "request";
          if (subscription) pending.updates = subscription.updates;
          if (op.type === "query-updated") {
            pending.result = op.value;
            pending.bytes = payloadSize(op.value);
          } else {
            pending.error = op.error;
          }
        } else {
          this.push({
            id: ++this.sequence,
            kind: "query",
            path,
            status: op.type === "query-failed" ? "error" : "success",
            startedAt: now,
            // 推送间隔不是操作耗时；Performance 只统计真实请求耗时。
            durationMs: null,
            result: op.type === "query-updated" ? op.value : undefined,
            ...(op.type === "query-failed" ? { error: op.error } : {}),
            logs,
            key: op.queryId,
            trigger: "update",
            ...(subscription ? { updates: subscription.updates } : {}),
            ...(op.type === "query-updated" ? { bytes: payloadSize(op.value) } : {}),
          });
        }
        if (this.settings.captureLogs) {
          for (const line of op.logs) {
            const parsed = parseLogLine(line);
            this.logLines.push({
              at: this.now(),
              path,
              kind: "query",
              level: parsed.level,
              line: parsed.message,
            });
          }
        }
        this.afterRecord(op.type === "query-failed");
        this.trim();
        continue;
      }
      if (op.type === "query-removed") {
        const queryKey = this.key(connectionId, op.queryId);
        this.liveQueries.delete(queryKey);
        this.pendingQueries.delete(queryKey);
        this.lastUpdateAt.delete(queryKey);
        continue;
      }
      if (op.type === "mutation-response" || op.type === "action-response") {
        const requestKey = this.key(connectionId, op.requestId);
        const event = this.pendingRequests.get(requestKey);
        this.pendingRequests.delete(requestKey);
        if (event) {
          event.status = op.success ? "success" : "error";
          event.durationMs = this.now() - event.startedAt;
          if (op.success) event.result = op.result;
          else event.error = op.error ?? "unknown error";
          event.logs = this.settings.captureLogs ? op.logs : [];
          event.bytes = payloadSize(op.success ? op.result : op.error);
          const lines = this.settings.captureLogs ? op.logs : [];
          for (const line of lines) {
            const parsed = parseLogLine(line);
            this.logLines.push({
              at: this.now(),
              path: event.path,
              kind: event.kind,
              level: parsed.level,
              line: parsed.message,
            });
          }
          this.afterRecord(!op.success);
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
          trigger: "request",
        });
      }
    }
  }

  private push(event: ActivityEvent): void {
    this.events.push(event);
    this.trim();
  }

  /**
   * Common bookkeeping after a server frame was turned into rows.
   *
   * `autoPauseOnError` exists for the same reason the official overlay has it: an
   * error is usually followed by a burst of retries, and the row you want to read
   * disappears before you can.
   */
  private afterRecord(hadError: boolean): void {
    if (hadError && this.settings.autoPauseOnError) {
      this.settings.paused = true;
      writeStorage(SETTINGS_STORAGE_KEY, JSON.stringify(this.settings));
    }
    this.schedulePersist();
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

  /** Mean duration of one kind over completed operations. */
  average(kind: ActivityKind): number | null {
    const durations = this.events
      .filter((event) => event.kind === kind && event.durationMs !== null)
      .map((event) => event.durationMs as number);
    if (durations.length === 0) return null;
    return durations.reduce((sum, value) => sum + value, 0) / durations.length;
  }

  /** Number of failed operations of one kind (query failures, mutation errors, ...). */
  errorsOf(kind: ActivityKind): number {
    return this.events.filter((event) => event.kind === kind && event.status === "error")
      .length;
  }

  /**
   * Per-function aggregates, most-called first.
   *
   * Mirrors the official Performance tab's "BY FUNCTION (top 20)" table: calls, mean,
   * p95 and error count for each `path`, so a single slow function stands out even
   * when the overall average looks fine.
   */
  byFunction(limit = 20): Array<{
    kind: ActivityKind;
    path: string;
    calls: number;
    errors: number;
    average: number | null;
    p95: number | null;
  }> {
    const groups = new Map<string, ActivityEvent[]>();
    for (const event of this.events) {
      const existing = groups.get(event.path);
      if (existing) existing.push(event);
      else groups.set(event.path, [event]);
    }
    const rows = [...groups.entries()].map(([path, events]) => {
      const completed = events
        .filter((event) => event.durationMs !== null)
        .map((event) => event.durationMs as number)
        .sort((a, b) => a - b);
      const rank = completed.length === 0 ? -1 : Math.ceil(0.95 * completed.length) - 1;
      return {
        kind: events[0]?.kind ?? "query",
        path,
        calls: events.length,
        errors: events.filter((event) => event.status === "error").length,
        average:
          completed.length === 0
            ? null
            : completed.reduce((sum, value) => sum + value, 0) / completed.length,
        p95: rank < 0 ? null : (completed[rank] ?? null),
      };
    });
    return rows.sort((a, b) => b.calls - a.calls).slice(0, limit);
  }

  /**
   * Mean latency per second over the last `windowSeconds`, oldest first.
   *
   * The official Performance tab draws a 60-second latency chart from these: one
   * slot per second, `null` for seconds without a completed call. Bucketing the
   * already-recorded events keeps this cheap — no timer, no extra state.
   */
  latencySamples(kind: ActivityKind | "all", windowSeconds = 60): Array<number | null> {
    const now = this.now();
    const buckets: Array<{ total: number; count: number }> = Array.from(
      { length: windowSeconds },
      () => ({ total: 0, count: 0 }),
    );
    for (const event of this.events) {
      if (event.durationMs === null) continue;
      if (kind !== "all" && event.kind !== kind) continue;
      const age = now - event.startedAt;
      if (age < 0 || age >= windowSeconds * 1000) continue;
      const slot = buckets[windowSeconds - 1 - Math.floor(age / 1000)];
      if (!slot) continue;
      slot.total += event.durationMs;
      slot.count += 1;
    }
    return buckets.map((bucket) =>
      bucket.count === 0 ? null : bucket.total / bucket.count,
    );
  }

  /** One saved time-travel snapshot (see {@link saveSnapshot}). */
  saveSnapshot(): Snapshot | null {
    const exported = this.exportSession();
    const snapshots = this.snapshots();
    if (this.events.length === 0) return null;
    const snapshot: Snapshot = {
      id: (snapshots[0]?.id ?? 0) + 1,
      at: Date.now(),
      label: `${this.events.length} events`,
      events: exported.events,
      logs: exported.logs,
    };
    // Keep the newest few: this is a debug convenience, not an archive.
    writeStorage(
      SNAPSHOTS_STORAGE_KEY,
      JSON.stringify({
        version: EVENTS_STORAGE_VERSION,
        snapshots: [snapshot, ...snapshots].slice(0, 10),
      }),
    );
    return snapshot;
  }

  /** Saved snapshots, newest first. */
  snapshots(): Snapshot[] {
    const raw = readStorage(SNAPSHOTS_STORAGE_KEY);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as { version?: number; snapshots?: Snapshot[] };
      if (parsed.version !== EVENTS_STORAGE_VERSION) return [];
      return Array.isArray(parsed.snapshots) ? parsed.snapshots : [];
    } catch {
      return [];
    }
  }

  /** Restore one snapshot's events and logs, replacing the current history. */
  restoreSnapshot(id: number): boolean {
    const snapshot = this.snapshots().find((entry) => entry.id === id);
    if (!snapshot) return false;
    this.importSession({ events: snapshot.events, logs: snapshot.logs });
    return true;
  }

  /** Delete one snapshot. */
  deleteSnapshot(id: number): void {
    const remaining = this.snapshots().filter((entry) => entry.id !== id);
    writeStorage(
      SNAPSHOTS_STORAGE_KEY,
      JSON.stringify({ version: EVENTS_STORAGE_VERSION, snapshots: remaining }),
    );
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
    const counts: Record<ActivityKind, number> = {
      query: 0,
      mutation: 0,
      action: 0,
      connect: 0,
    };
    for (const event of this.events) counts[event.kind] += 1;
    return counts;
  }

  /**
   * Session snapshot with absolute timestamps, for `Export`.
   *
   * Same conversion as persistence: `performance.now()` values are meaningless in
   * another page, so exported files carry epoch milliseconds.
   */
  exportSession(): {
    settings: DevToolsSettings;
    events: ActivityEvent[];
    logs: LogLine[];
  } {
    const origin = typeof performance === "undefined" ? 0 : performance.timeOrigin;
    return {
      settings: this.getSettings(),
      events: this.events.map((event) => ({
        ...event,
        startedAt: event.startedAt + origin,
      })),
      logs: this.logLines.map((line) => ({ ...line, at: line.at + origin })),
    };
  }

  /**
   * Replace the history with an exported session.
   *
   * Only rows and log lines are restored: live-subscription state belongs to the
   * running client, and replaying a stale snapshot of it would lie about what the
   * app is subscribed to right now.
   */
  importSession(snapshot: {
    settings?: Partial<DevToolsSettings>;
    events?: ActivityEvent[];
    logs?: LogLine[];
  }): void {
    // 先完整验证 / 转换，再一次性写入；坏文件不能留下半套状态。
    if (snapshot.events !== undefined && !Array.isArray(snapshot.events)) {
      throw new Error("Invalid session: events must be an array.");
    }
    if (snapshot.logs !== undefined && !Array.isArray(snapshot.logs)) {
      throw new Error("Invalid session: logs must be an array.");
    }
    const origin = typeof performance === "undefined" ? 0 : performance.timeOrigin;
    const events = (snapshot.events ?? [])
      .filter(
        (event): event is ActivityEvent => Boolean(event) && typeof event.id === "number",
      )
      .slice(-this.limit)
      .map((event) => ({ ...event, startedAt: event.startedAt - origin }));
    const logs = (snapshot.logs ?? [])
      .filter((line): line is LogLine => Boolean(line) && typeof line.at === "number")
      .slice(-this.limit)
      .map((line) => ({ ...line, at: line.at - origin }));

    if (snapshot.settings) this.updateSettings(snapshot.settings);
    this.events = events;
    this.logLines = logs;
    // 旧的在途请求会在响应到达时写入已被替换的对象，直接丢弃。
    this.pendingRequests.clear();
    this.pendingQueries.clear();
    this.lastUpdateAt.clear();
    this.sequence = this.events.reduce((max, event) => Math.max(max, event.id), 0);
    this.schedulePersist();
  }

  /** Drop all history; live subscriptions stay because the client still holds them. */
  clear(): void {
    this.events = [];
    this.logLines = [];
    this.pendingRequests.clear();
    this.pendingQueries.clear();
    this.lastUpdateAt.clear();
    // 立即覆盖持久化历史，避免刷新页面或下一次防抖写入前又恢复旧记录。
    this.persistEvents();
  }

  /**
   * 清理一个 WebSocket 连接的订阅与未完成请求索引。
   * socket 关闭后调用，避免重连时新连接使用新 connectionId，旧订阅却永远留在界面上。
   */
  disconnect(connectionId: number): void {
    const prefix = this.key(connectionId, 0).slice(0, -1);
    for (const map of [
      this.liveQueries,
      this.pendingQueries,
      this.lastUpdateAt,
      this.pendingRequests,
    ] as Array<Map<string, unknown>>) {
      for (const key of map.keys()) {
        if (key.startsWith(prefix)) map.delete(key);
      }
    }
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
 *
 * 「onConnectionClose」在原生 socket 关闭时收到该连接的 connectionId，用于清理
 * 订阅计数；清理函数会恢复应用原有的监听器、发送函数和挂起队列。
 */
export function observeWebSockets(
  onFrame: (direction: "in" | "out", text: string, connectionId: number) => void,
  getDelay: () => number = () => 0,
  onConnectionClose?: (connectionId: number) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const Native = window.WebSocket;
  if (!Native) return () => {};

  type SocketEntry = { socket: WebSocket; restore: () => void };
  const sockets = new Set<SocketEntry>();
  let nextConnectionId = 1;

  const Wrapped = function (
    this: unknown,
    url: string | URL,
    protocols?: string | string[],
  ): WebSocket {
    const socket = protocols === undefined ? new Native(url) : new Native(url, protocols);
    const connectionId = nextConnectionId++;
    const originalSend = socket.send;
    const originalAdd = socket.addEventListener;
    const originalRemove = socket.removeEventListener;
    const nativeAdd = originalAdd.bind(socket);
    const nativeRemove = originalRemove.bind(socket);

    let outQueue: Array<{ data: unknown; due: number }> = [];
    let outTimer: number | undefined;
    let lastDue = 0;
    const flushOut = () => {
      if (outTimer !== undefined || outQueue.length === 0) return;
      const wait = Math.max(0, outQueue[0]!.due - Date.now());
      outTimer = window.setTimeout(() => {
        outTimer = undefined;
        const now = Date.now();
        while (outQueue.length > 0 && outQueue[0]!.due <= now) {
          const item = outQueue.shift()!;
          try {
            originalSend.call(socket, item.data as never);
          } catch {
            // The socket may have closed while the frame was queued.
          }
        }
        flushOut();
      }, wait);
    };

    // 同一方向的帧必须保序：后一帧的发送时间不能早于前一帧。
    socket.send = ((data: unknown) => {
      if (typeof data === "string") onFrame("out", data, connectionId);
      const delay = Math.max(0, getDelay());
      if (delay <= 0 && outQueue.length === 0) {
        originalSend.call(socket, data as never);
        return;
      }
      const due = Math.max(Date.now() + delay, lastDue);
      lastDue = due;
      outQueue.push({ data, due });
      flushOut();
    }) as typeof socket.send;

    /*
     * 入站事件共用一条按到期时间排序的队列：同一条事件只计算一次延迟，
     * 它的所有监听器在同一个 due 投递；非 message 事件只作为屏障排在已排队消息之后，
     * 避免 close / error 越过仍在模拟延迟中的消息。同一次原生派发的 Event 对象相同，
     * 用 WeakMap 按事件记录 due 即可让各监听器共享一次 getDelay() 结果。
     */
    type InboundItem = { due: number; deliver: () => void };
    const inboundQueue: InboundItem[] = [];
    const eventDues = new WeakMap<Event, number>();
    let inTimer: number | undefined;
    let lastInDue = 0;
    const flushIn = () => {
      if (inTimer !== undefined || inboundQueue.length === 0) return;
      const wait = Math.max(0, inboundQueue[0]!.due - Date.now());
      inTimer = window.setTimeout(() => {
        inTimer = undefined;
        const now = Date.now();
        while (inboundQueue.length > 0 && inboundQueue[0]!.due <= now) {
          inboundQueue.shift()!.deliver();
        }
        flushIn();
      }, wait);
    };
    const scheduleInbound = (type: string, event: Event, deliver: () => void): void => {
      let due = eventDues.get(event);
      if (due === undefined) {
        const delay = type === "message" ? Math.max(0, getDelay()) : 0;
        due = Math.max(Date.now() + delay, lastInDue);
        lastInDue = due;
        eventDues.set(event, due);
      }
      if (due <= Date.now() && inboundQueue.length === 0) {
        deliver();
        return;
      }
      inboundQueue.push({ due, deliver });
      flushIn();
    };

    // Convex 大 Transition 会拆成 TransitionChunk；先按连接组装再解码。
    let chunkBuffer: {
      transitionId: unknown;
      totalParts: number;
      chunks: string[];
    } | null = null;
    const recordIncoming = (text: string) => {
      let parsed: Record<string, unknown> | undefined;
      try {
        const value = JSON.parse(text) as unknown;
        parsed =
          value && typeof value === "object"
            ? (value as Record<string, unknown>)
            : undefined;
      } catch {
        parsed = undefined;
      }
      if (
        parsed?.type === "TransitionChunk" &&
        typeof parsed.chunk === "string" &&
        Number.isInteger(parsed.partNumber) &&
        Number.isInteger(parsed.totalParts)
      ) {
        const transitionId = parsed.transitionId;
        const totalParts = parsed.totalParts as number;
        const partNumber = parsed.partNumber as number;
        if (
          !chunkBuffer ||
          chunkBuffer.transitionId !== transitionId ||
          chunkBuffer.totalParts !== totalParts
        ) {
          chunkBuffer = { transitionId, totalParts, chunks: [] };
        }
        if (partNumber !== chunkBuffer.chunks.length) {
          chunkBuffer = null;
          return;
        }
        chunkBuffer.chunks.push(parsed.chunk);
        if (chunkBuffer.chunks.length === totalParts) {
          const full = chunkBuffer.chunks.join("");
          chunkBuffer = null;
          onFrame("in", full, connectionId);
        }
        return;
      }
      chunkBuffer = null;
      onFrame("in", text, connectionId);
    };

    // WebSocket 实际会派发的顺序事件；open 之前没有待投递消息，无需包装。
    const orderedEvents = new Set(["message", "close", "error"]);
    const listenerStacks = new Map<
      EventListenerOrEventListenerObject,
      Map<string, EventListener[]>
    >();
    const wrappedRegistrations: Array<{
      type: string;
      listener: EventListenerOrEventListenerObject;
      wrapped: EventListener;
      options?: boolean | EventListenerOptions;
    }> = [];
    const captureOf = (options?: boolean | EventListenerOptions): boolean =>
      typeof options === "object" && options !== null
        ? Boolean(options.capture)
        : Boolean(options);
    const wrap =
      (type: string, listener: EventListenerOrEventListenerObject): EventListener =>
      (event: Event) => {
        scheduleInbound(type, event, () => {
          if (typeof listener === "function") listener.call(socket, event);
          else listener.handleEvent(event);
        });
      };

    socket.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ) => {
      if (!listener) return;
      if (!orderedEvents.has(type)) {
        nativeAdd(type, listener, options);
        return;
      }
      const wrapped = wrap(type, listener);
      const capture = captureOf(options);
      let byKey = listenerStacks.get(listener);
      if (!byKey) {
        byKey = new Map();
        listenerStacks.set(listener, byKey);
      }
      const stackKey = `${type}:${capture}`;
      const stack = byKey.get(stackKey) ?? [];
      stack.push(wrapped);
      byKey.set(stackKey, stack);
      wrappedRegistrations.push({ type, listener, wrapped, options });
      nativeAdd(type, wrapped, options);
    }) as typeof socket.addEventListener;

    socket.removeEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | EventListenerOptions,
    ) => {
      if (!listener) return;
      if (!orderedEvents.has(type)) {
        nativeRemove(type, listener, options);
        return;
      }
      const capture = captureOf(options);
      const stack = listenerStacks.get(listener)?.get(`${type}:${capture}`);
      const wrapped = stack?.pop();
      if (!wrapped) {
        nativeRemove(type, listener, options);
        return;
      }
      const index = wrappedRegistrations.findIndex((entry) => entry.wrapped === wrapped);
      if (index >= 0) wrappedRegistrations.splice(index, 1);
      nativeRemove(type, wrapped, options);
    }) as typeof socket.removeEventListener;

    // Convex 使用 onmessage / onclose / onerror 属性接收事件；属性访问器同样要包装。
    const handlerEvents = ["message", "close", "error"] as const;
    const assignedHandlers = new Map<
      string,
      ((this: WebSocket, event: Event) => unknown) | null
    >();
    const wrappedHandlers = new Map<string, EventListener>();
    for (const type of handlerEvents) {
      Object.defineProperty(socket, `on${type}`, {
        configurable: true,
        get: () => assignedHandlers.get(type) ?? null,
        set: (handler: unknown) => {
          const previous = wrappedHandlers.get(type);
          if (previous) {
            nativeRemove(type, previous);
            wrappedHandlers.delete(type);
          }
          const assigned =
            typeof handler === "function"
              ? (handler as (this: WebSocket, event: Event) => unknown)
              : null;
          assignedHandlers.set(type, assigned);
          if (!assigned) return;
          const wrapped: EventListener = (event) => {
            scheduleInbound(type, event, () => {
              assigned.call(socket, event);
            });
          };
          wrappedHandlers.set(type, wrapped);
          nativeAdd(type, wrapped);
        },
      });
    }

    const observer = (event: Event) => {
      if (typeof (event as MessageEvent).data === "string") {
        recordIncoming((event as MessageEvent).data);
      }
    };
    nativeAdd("message", observer as EventListener);

    let restored = false;
    let entry: SocketEntry | undefined;
    const onSocketClose = () => {
      if (entry) sockets.delete(entry);
      onConnectionClose?.(connectionId);
    };
    entry = {
      socket,
      restore: () => {
        if (restored) return;
        restored = true;
        nativeRemove("close", onSocketClose);
        if (outTimer !== undefined) {
          window.clearTimeout(outTimer);
          outTimer = undefined;
        }
        if (inTimer !== undefined) {
          window.clearTimeout(inTimer);
          inTimer = undefined;
        }
        const pendingOut = outQueue.splice(0);
        const pendingIn = inboundQueue.splice(0);
        nativeRemove("message", observer as EventListener);
        for (const [type, wrapped] of wrappedHandlers) {
          nativeRemove(type, wrapped);
        }
        wrappedHandlers.clear();
        /*
         * 先恢复原生 send、监听注册与属性，再重新挂回应用监听并投递挂起事件：
         * 这样应用在回调里重新注册监听或调用 send 时直接走原生实现，不会再次被包装
         * 或滞留在旧队列。
         */
        for (const registration of wrappedRegistrations) {
          nativeRemove(registration.type, registration.wrapped, registration.options);
        }
        socket.send = originalSend;
        socket.addEventListener = originalAdd;
        socket.removeEventListener = originalRemove;
        for (const registration of wrappedRegistrations) {
          nativeAdd(registration.type, registration.listener, registration.options);
        }
        wrappedRegistrations.length = 0;
        for (const type of handlerEvents) {
          const property = `on${type}`;
          delete (socket as unknown as Record<string, unknown>)[property];
          const assigned = assignedHandlers.get(type);
          if (assigned) {
            (socket as unknown as Record<string, unknown>)[property] = assigned;
          }
        }
        for (const item of pendingOut) {
          try {
            originalSend.call(socket, item.data as never);
          } catch {
            // socket 可能已经关闭，清理阶段不再抛出。
          }
        }
        for (const item of pendingIn) item.deliver();
      },
    };
    nativeAdd("close", onSocketClose);
    sockets.add(entry);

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
    for (const entry of sockets) entry.restore();
    sockets.clear();
    window.WebSocket = Native;
  };
}

// ---------------------------------------------------------------------------
// Overlay UI
// ---------------------------------------------------------------------------

/**
 * Styles of the overlay, in its own shadow root.
 *
 * The overlay is an instrument panel, not an app surface: it keeps its own
 * self-contained mono-on-warm-neutral palette (4px radius, hairline borders) so it
 * reads as a separate tool injected into the page and never inherits ambiguous
 * styling from the host application, which may use any theme at all. DESIGN.md
 * governs the product surfaces in this repository; the values here are therefore
 * deliberately spelled out instead of reading the app's CSS variables.
 */
const STYLES = `
:host { all: initial; }
* { box-sizing: border-box; }
/* hidden must win: the panel, the launcher and the hover card all set an explicit
   display, which otherwise overrides the UA rule for the attribute and makes
   "closed" elements stay visible (the panel would never close, the hover card would
   never go away). */
[hidden] { display: none !important; }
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
/* Dragged position: left / top come from the stored anchor. */
.floating { left: auto; right: auto; top: auto; bottom: auto; }
.launch.dragging, .panel.dragging { cursor: grabbing; user-select: none; }
.header { cursor: grab; }
.header:active { cursor: grabbing; }
.header button { cursor: pointer; }
.bottom-right { right: 16px; bottom: 16px; }
.bottom-left { left: 16px; bottom: 16px; }
.top-right { right: 16px; top: 16px; }
.top-left { left: 16px; top: 16px; }
.panel {
  position: fixed; z-index: 2147483000;
  display: flex; flex-direction: column;
  width: min(var(--panel-width, 920px), max(1px, calc(100vw - 32px)));
  height: min(var(--panel-height, 560px), max(1px, calc(100vh - 32px)));
  border: 1px solid var(--hairline); border-radius: 4px;
  background: var(--canvas); color: var(--ink);
  overflow: hidden;
}
.panel-content { display: contents; }
.resize-handle {
  position: absolute; right: 0; bottom: 0; z-index: 2;
  width: 20px; height: 20px; padding: 0; border: 0;
  color: var(--mute); background: var(--canvas);
  font: inherit; cursor: nwse-resize; touch-action: none;
}
.resize-handle[data-x="-1"] { left: 0; right: auto; transform: scaleX(-1); cursor: nesw-resize; }
.resize-handle[data-y="-1"] { top: 0; bottom: auto; transform: scaleY(-1); cursor: nesw-resize; }
.resize-handle[data-x="-1"][data-y="-1"] { transform: scale(-1); cursor: nwse-resize; }
.panel:has(.resize-handle[data-x="-1"][data-y="-1"]) .header { padding-left: 24px; }
.panel:has(.resize-handle[data-x="1"][data-y="-1"]) .header { padding-right: 24px; }
.resize-handle:hover, .resize-handle:focus-visible { color: var(--accent); }
.resize-handle:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.header {
  display: flex; align-items: center; gap: 8px;
  padding: 8px 10px; border-bottom: 1px solid var(--hairline);
}
.title { flex: none; font-weight: 600; letter-spacing: 0.02em; }
.tabs {
  display: flex; flex: 0 1 auto; min-width: 0; gap: 2px; margin-left: 8px;
  overflow-x: auto; overscroll-behavior-x: contain; scrollbar-width: thin;
}
.tab {
  flex: none; white-space: nowrap;
  border: 0; background: transparent; color: var(--mute);
  font: inherit; padding: 4px 8px; border-radius: 4px; cursor: pointer;
}
.tab:hover { background: var(--soft); color: var(--ink); }
.tab[data-active="true"] { background: var(--card); color: var(--ink); }
.tab-count { color: var(--ash); font-size: 10px; margin-left: 4px; }
.spacer { flex: 1; }
.header > :is(.status, button) { flex-shrink: 0; }
.status { display: flex; align-items: center; gap: 5px; font-size: 10px; color: var(--mute); }
.status .dot { width: 6px; height: 6px; border-radius: 999px; background: var(--danger); }
.status .dot.paused { background: var(--ash); }
.status.paused { color: var(--ash); }
.action {
  border: 1px solid var(--hairline); background: var(--canvas); color: var(--ink);
  font: inherit; padding: 3px 8px; border-radius: 4px; cursor: pointer;
}
.action:hover { background: var(--soft); }
.icon-action {
  display: inline-flex; align-items: center; justify-content: center;
  width: 26px; height: 24px; padding: 0;
  border: 1px solid var(--hairline); border-radius: 4px;
  background: var(--canvas); color: var(--ink); cursor: pointer;
}
.icon-action:hover { background: var(--soft); }
.icon-action:focus-visible { outline: 1px solid var(--accent); outline-offset: 1px; }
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
.tab-column { display: flex; flex: 1; min-width: 0; flex-direction: column; }
.list { flex: 1; min-width: 0; overflow: auto; }
.list.with-detail { flex: 0 0 46%; border-right: 1px solid var(--hairline); }
.row {
  display: grid; grid-template-columns: 18px 8px 1fr auto;
  gap: 8px; align-items: center;
  padding: 4px 10px; border-bottom: 1px solid var(--hairline);
  cursor: pointer;
}
/* Subscriptions rows keep the older shape: id, status, path, updates + age. */
.row.subscription { grid-template-columns: 40px 64px minmax(0, 1fr) auto; }
.type-icon {
  display: inline-flex; align-items: center; justify-content: center;
  width: 17px; height: 17px; border-radius: 4px;
  font-size: 9px; font-weight: 600; line-height: 1;
  background: color-mix(in oklab, var(--accent) 22%, transparent);
  color: var(--accent);
}
.type-icon.mutation { background: color-mix(in oklab, #b07cff 22%, transparent); color: #b07cff; }
.type-icon.action { background: color-mix(in oklab, var(--success) 22%, transparent); color: var(--success); }
.type-icon.connect { background: color-mix(in oklab, var(--warning) 22%, transparent); color: var(--warning); }
.row-dot { font-size: 8px; line-height: 1; text-align: center; color: var(--success); }
.row-dot.error { color: var(--danger); }
.row-dot.pending { color: var(--ash); }
.row-meta { display: inline-flex; align-items: center; gap: 6px; color: var(--mute); font-size: 10px; }
.row-updates { color: var(--accent); }
.row-bytes { color: var(--ash); }
.row:hover { background: var(--soft); }
.row[data-selected="true"] { background: var(--card); }
.row .time { color: var(--ash); font-size: 10px; white-space: nowrap; }
.row .path { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.row .args { color: var(--ash); font-size: 10px; }
.row .duration { text-align: right; color: var(--mute); font-size: 10px; }
.badge { font-size: 10px; padding: 1px 5px; border-radius: 4px; border: 1px solid var(--hairline); text-align: center; }
.badge.query { color: var(--accent); }
.badge.update { color: var(--accent); opacity: 0.75; }
.badge.mutation { color: var(--warning); }
.badge.action { color: var(--success); }
.badge.auth, .badge.connect { color: var(--mute); }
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
.panel, .list, .detail, .settings, .sub-pre, .section pre, .hover-card, .hover-pre {
  /* Thin scrollbars in the overlay's own colours: the host page's scrollbar styles
     do not reach into this shadow root, and the default one is a big grey gutter. */
  scrollbar-width: thin;
  scrollbar-color: var(--hairline) transparent;
}
.root *::-webkit-scrollbar { width: 8px; height: 8px; }
.root *::-webkit-scrollbar-track { background: transparent; }
.root *::-webkit-scrollbar-thumb {
  background: var(--hairline);
  border: 2px solid transparent;
  border-radius: 999px;
  background-clip: padding-box;
}
.root *::-webkit-scrollbar-thumb:hover { background: var(--ash); background-clip: padding-box; }
.root *::-webkit-scrollbar-corner { background: transparent; }
.hover-card {
  position: fixed; z-index: 2147483001;
  /* Moving between rows animates instead of jumping; the first appearance opts out
     in JS so the card does not fly in from a stale position. */
  transition: left 110ms ease, top 110ms ease, opacity 90ms ease;
  display: flex; flex-direction: column; gap: 6px;
  width: min(420px, calc(100vw - 16px)); max-height: 60vh; overflow: auto;
  padding: 10px; border: 1px solid var(--hairline); border-radius: 6px;
  background: var(--canvas); color: var(--ink);
  font-family: var(--mono); font-size: 11px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
}
.hover-block { display: flex; flex-direction: column; gap: 2px; }
.hover-header { display: flex; align-items: center; gap: 6px; }
.hover-path { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hover-status { font-size: 10px; padding: 1px 6px; border-radius: 4px; border: 1px solid var(--hairline); }
.hover-status.success { color: var(--success); border-color: color-mix(in oklab, var(--success) 45%, transparent); }
.hover-status.error { color: var(--danger); border-color: color-mix(in oklab, var(--danger) 45%, transparent); }
.hover-status.pending { color: var(--ash); }
.hover-meta { display: flex; flex-wrap: wrap; gap: 6px; color: var(--mute); font-size: 10px; }
.hover-meta span { border: 1px solid var(--hairline); border-radius: 4px; padding: 0 5px; }
.hover-section {
  display: flex; justify-content: space-between; gap: 8px;
  color: var(--mute); font-size: 10px; letter-spacing: 0.06em; margin-top: 4px;
}
.hover-size { color: var(--ash); }
.hover-pre {
  margin: 0; padding: 6px 8px; border: 1px solid var(--hairline); border-radius: 4px;
  background: var(--soft); font: inherit; white-space: pre-wrap; word-break: break-word;
  max-height: 180px; overflow: auto;
}
.spark-rows { display: flex; flex-direction: column; gap: 2px; padding: 0 10px 8px; }
.spark-row { display: flex; align-items: center; gap: 8px; }
.spark-label { width: 74px; color: var(--mute); font-size: 10px; }
.spark { flex: 1; min-width: 0; color: var(--accent); }
.spark-value { width: 64px; text-align: right; color: var(--mute); font-size: 10px; }
.snapshot-list { display: flex; flex-direction: column; gap: 4px; padding-left: 178px; }
.snapshot-row { display: flex; align-items: center; gap: 6px; }
.snapshot-label { flex: 1; color: var(--mute); font-size: 10px; }
.perf-summary { padding: 8px 10px; color: var(--mute); border-bottom: 1px solid var(--hairline); }
.perf-heading { margin: 14px 10px 4px; font-size: 10px; font-weight: 600; color: var(--mute); letter-spacing: 0.06em; }
.perf-table { display: flex; flex-direction: column; }
.perf-row {
  display: grid; grid-template-columns: 90px repeat(5, 1fr);
  gap: 8px; padding: 4px 10px; border-bottom: 1px solid var(--hairline);
}
.perf-row.functions { grid-template-columns: 1fr 70px 80px 80px 50px; }
.perf-row span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.perf-row.header-row { color: var(--ash); font-size: 10px; }
.sub-heading { margin: 8px 10px 2px; font-size: 10px; color: var(--mute); letter-spacing: 0.06em; }
.sub-pre {
  margin: 0 10px 6px; padding: 6px 8px; border: 1px solid var(--hairline); border-radius: 4px;
  background: var(--soft); font: inherit; white-space: pre-wrap; word-break: break-word;
  max-height: 160px; overflow: auto;
}
.settings { padding: 10px; display: flex; flex-direction: column; gap: 10px; }
.setting { display: flex; align-items: center; gap: 8px; cursor: pointer; }
.setting input[type="checkbox"] { width: 14px; height: 14px; accent-color: var(--accent); }
.setting-label { min-width: 170px; }
.setting-hint { color: var(--ash); font-size: 10px; }
.shortcuts { display: flex; flex-direction: column; gap: 3px; }
.shortcuts kbd {
  display: inline-block; min-width: 128px; padding: 1px 5px;
  border: 1px solid var(--hairline); border-radius: 4px; background: var(--soft);
  font: inherit; font-size: 10px; color: var(--ink);
}
.setting-number, .setting-language {
  height: 24px; padding: 0 6px;
  border: 1px solid var(--hairline); border-radius: 4px;
  background: var(--soft); color: var(--ink); font: inherit;
}
.setting-number { width: 88px; }
/* Phones: the header cannot fit the title + four tabs + actions, so the title
   goes away, the tabs scroll and the list/detail stack vertically. */
@media (max-width: 640px) {
  .title { display: none; }
  .header, .tabs { min-width: 0; }
  .tabs { flex: 1; margin-left: 0; }
  /* Two lines on phones: icon + path, then the meta line (counts, size, time).
     A single line cannot hold them at ~400px without clipping the timestamp. */
  .row.subscription {
    grid-template-columns: 40px 64px minmax(0, 1fr);
    grid-template-areas:
      "id status path"
      ".  .      meta";
    row-gap: 2px;
  }
  .row.subscription .time { grid-area: id; }
  .row.subscription .badge { grid-area: status; }
  .row.subscription .path { grid-area: path; }
  .row.subscription .duration { grid-area: meta; justify-self: start; }
  .row {
    grid-template-columns: 18px 8px minmax(0, 1fr);
    grid-template-areas:
      "icon dot path"
      ".    .   meta";
    row-gap: 2px;
    column-gap: 8px;
  }
  .row .type-icon { grid-area: icon; }
  .row .row-dot { grid-area: dot; }
  .row .path { grid-area: path; }
  .row .row-meta { grid-area: meta; justify-content: flex-start; }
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

/** SVG path definitions for the header actions (drawn inline: the overlay has no icon dependency). */
const ICON_PATHS = {
  pause: ["M9 5v14", "M15 5v14"],
  play: ["M8 5l11 7-11 7z"],
  download: ["M12 4v10", "M8 11l4 4 4-4", "M5 19h14"],
  clear: ["M4 7h16", "M9 7V4h6v3", "M6 7l1 13h10l1-13"],
  close: ["M6 6l12 12", "M18 6L6 18"],
} as const;

/** One icon-only header button with an accessible label and a tooltip. */
function iconButton(
  name: keyof typeof ICON_PATHS,
  label: string,
  onClick: () => void,
): HTMLButtonElement {
  const button = el("button", "icon-action");
  button.type = "button";
  button.setAttribute("aria-label", label);
  button.title = label;
  button.addEventListener("click", onClick);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.8");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  for (const d of ICON_PATHS[name]) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  button.append(svg);
  return button;
}
/** Short relative time ("12s ago", "3m ago"), as used by the subscriptions table. */
function relativeTime(at: number, text: DevToolsMessages): string {
  const delta = Math.max(0, performance.now() - at);
  if (delta < 2_000) return text.justNow;
  if (delta < 60_000) return text.secondsAgo(Math.round(delta / 1000));
  if (delta < 3_600_000) return text.minutesAgo(Math.round(delta / 60_000));
  return text.hoursAgo(Math.round(delta / 3_600_000));
}

/**
 * Mini latency chart for the last 60 seconds.
 *
 * Drawn as an inline SVG polyline in the overlay's own colours (no chart library):
 * one point per second, gaps where nothing completed. The newest second is on the
 * right, matching the official text.latencyHeading strip.
 */
function sparkline(
  values: Array<number | null>,
  text: DevToolsMessages,
  width = 220,
  height = 20,
): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  svg.setAttribute("class", "spark");

  const baseline = document.createElementNS("http://www.w3.org/2000/svg", "line");
  baseline.setAttribute("x1", "0");
  baseline.setAttribute("x2", String(width));
  baseline.setAttribute("y1", String(height - 1));
  baseline.setAttribute("y2", String(height - 1));
  baseline.setAttribute("stroke", "currentColor");
  baseline.setAttribute("stroke-opacity", "0.18");
  svg.append(baseline);

  const points: string[] = [];
  const max = Math.max(1, ...values.map((value) => value ?? 0));
  values.forEach((value, index) => {
    if (value === null) return;
    const x = (index / Math.max(1, values.length - 1)) * width;
    const y = height - 1 - (value / max) * (height - 3);
    points.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  });
  if (points.length > 1) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
    path.setAttribute("points", points.join(" "));
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", "1.4");
    path.setAttribute("stroke-linejoin", "round");
    svg.append(path);
  } else {
    // A single sample would otherwise draw nothing; mark it with a dot so a quiet
    // series still shows that something happened.
    for (const point of points) {
      const [x, y] = point.split(",");
      const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      dot.setAttribute("cx", x ?? "0");
      dot.setAttribute("cy", y ?? "0");
      dot.setAttribute("r", "1.6");
      dot.setAttribute("fill", "currentColor");
      svg.append(dot);
    }
  }
  svg.append(document.createElementNS("http://www.w3.org/2000/svg", "title"));
  (svg.lastElementChild as SVGTitleElement).textContent = text.peak(
    `${max.toFixed(1)}ms`,
  );
  return svg;
}
/** Compact byte size, matching the official `↓525B` payload column. */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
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
 * 挂载浮层并开始录制流量，返回移除界面并恢复 `window.WebSocket` 的清理函数。
 * `position` 默认为右下角；`locale` 是尚未保存语言偏好时的默认值，省略则跟随浏览器。
 * 无 DOM 的环境不挂载，返回空的清理函数。
 */
export function initDevTools(
  options: { position?: DevToolsPosition; locale?: DevToolsLocale } = {},
): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return () => {};
  }
  const position = options.position ?? "bottom-right";
  const store = new DevToolsStore();
  // Settings and history are per browser, like the official overlay: a reload or a
  // dev-server restart keeps the events you were looking at.
  store.loadSettings();
  store.restoreEvents();
  const unsubscribe = observeWebSockets(
    (direction, text, connectionId) => {
      if (direction === "out") store.recordClientFrame(text, connectionId);
      else store.recordServerFrame(text, connectionId);
      schedule();
    },
    () => store.simulatedDelay(),
    (connectionId) => store.disconnect(connectionId),
  );

  const host = document.createElement("div");
  host.id = "vultro-devtools";
  const shadow = host.attachShadow({ mode: "open" });
  shadow.append(el("style", undefined, STYLES));

  const root = el("div", "root");
  shadow.append(root);
  const savedLocale = readStorage(LOCALE_STORAGE_KEY);
  let localePreference: DevToolsLocale | "auto" =
    savedLocale === "en" || savedLocale === "zh" || savedLocale === "auto"
      ? savedLocale
      : (options.locale ?? "auto");
  let locale = browserOrSelectedLocale();
  let text = devToolsMessages[locale];

  /** 手动选择优先；自动模式按浏览器的语言偏好顺序匹配。 */
  function browserOrSelectedLocale(): DevToolsLocale {
    return localePreference === "auto"
      ? resolveDevToolsLocale(...navigator.languages, navigator.language)
      : localePreference;
  }

  let open = false;
  let tab: "activity" | "subscriptions" | "performance" | "logs" | "settings" =
    "activity";
  let filter: "all" | ActivityKind | "error" = "all";
  /** Subscriptions tab filter and the expanded query id. */
  let subFilter: "all" | "active" | "errors" = "all";
  let expandedSubscription: number | null = null;
  /** Logs tab level filter and the auto-scroll switch. */
  let logLevel: LogLevel | "all" = "all";
  let autoScroll = true;
  /** Id of the activity row under the pointer, kept across re-renders. */
  let hoveredId: number | null = null;
  /**
   * Row element the card currently belongs to.
   *
   * Rows are recreated on every render, so the element reference is the only way a
   * global pointer check can tell whether the pointer is still where the card says
   * it is.
   */
  let hoveredRow: HTMLElement | null = null;
  /** When the last drag ended, so the synthetic `click` can be ignored. */
  let lastDragAt = 0;
  let search = "";
  let selectedId: number | null = null;
  let frame = 0;

  const launch = el("button", `launch ${position}`);
  launch.type = "button";
  const dot = el("span", "dot idle");
  launch.append(dot, el("span", undefined, "Vultro"));

  const panel = el("div", `panel ${position}`);
  panel.hidden = true;
  const panelContent = el("div", "panel-content");
  const resizeHandle = el("button", "resize-handle", "◢");
  resizeHandle.type = "button";
  panel.append(panelContent, resizeHandle);
  // One shared hover card, built once and only updated afterwards (per-row cards
  // would multiply DOM nodes, and rebuilding on every hover made the pointer stutter).
  const hoverCard = createHoverCard();
  root.append(launch, panel, hoverCard.root);

  /** 更新不会随标签页重建的元素，包括给读屏软件使用的语言和名称。 */
  function applyLocale(): void {
    root.lang = locale;
    launch.title = text.launch;
    resizeHandle.title = text.resizeHint;
    resizeHandle.setAttribute("aria-label", text.resizePanel);
    for (const key of ["args", "error", "result", "logs"] as const) {
      hoverCard.sections[key].title.textContent = text[key].toUpperCase();
    }
  }
  applyLocale();

  /*
   * Free positioning, kept per element: the floating button and the panel each
   * remember their own spot. Dragging the button while the panel is closed must not
   * drag the panel's position with it (and vice versa).
   */
  let launchAnchor: DevToolsAnchor | null = readAnchor("launch");
  let panelAnchor: DevToolsAnchor | null = readAnchor("panel");

  let panelSize = readPanelSize();

  function applyPanelSize(): void {
    const size =
      panelSize && clampPanelSize(panelSize, window.innerWidth, window.innerHeight);
    panel.style.setProperty("--panel-width", size ? `${size.width}px` : "");
    panel.style.setProperty("--panel-height", size ? `${size.height}px` : "");
  }

  function resizeDirections() {
    return {
      x: !panelAnchor && position.endsWith("right") ? -1 : 1,
      y: !panelAnchor && position.startsWith("bottom") ? -1 : 1,
    };
  }

  /** Place one of the two floating elements, from its anchor or the default corner. */
  function place(element: HTMLElement, kind: AnchorKind): void {
    const anchor = kind === "launch" ? launchAnchor : panelAnchor;
    element.classList.toggle("floating", anchor !== null);
    element.classList.toggle(position, anchor === null);
    if (!anchor) {
      element.style.left = "";
      element.style.top = "";
      return;
    }
    element.style.left = `${anchor.x}px`;
    element.style.top = `${anchor.y}px`;
  }

  function placeAll(): void {
    place(launch, "launch");
    place(panel, "panel");
    const direction = resizeDirections();
    resizeHandle.dataset.x = String(direction.x);
    resizeHandle.dataset.y = String(direction.y);
  }

  function resizePanel(size: PanelSize): void {
    panelSize = clampPanelSize(size, window.innerWidth, window.innerHeight);
    applyPanelSize();
    if (panelAnchor) setAnchor("panel", panelAnchor, panel);
  }

  function savePanelSize(): void {
    if (panelSize) writeStorage(PANEL_SIZE_STORAGE_KEY, JSON.stringify(panelSize));
    if (panelAnchor) writeAnchor("panel", panelAnchor);
  }

  // 句柄保留在重绘区域外，订阅更新时不会中断指针捕获。
  let resizeDrag:
    | (PanelSize & {
        pointerId: number;
        x: number;
        y: number;
        direction: ReturnType<typeof resizeDirections>;
      })
    | null = null;
  resizeHandle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || resizeDrag) return;
    const { width, height } = panel.getBoundingClientRect();
    resizeDrag = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      width,
      height,
      direction: resizeDirections(),
    };
    resizeHandle.setPointerCapture(event.pointerId);
  });
  resizeHandle.addEventListener("pointermove", (event) => {
    if (!resizeDrag || event.pointerId !== resizeDrag.pointerId) return;
    resizePanel({
      width: resizeDrag.width + (event.clientX - resizeDrag.x) * resizeDrag.direction.x,
      height: resizeDrag.height + (event.clientY - resizeDrag.y) * resizeDrag.direction.y,
    });
  });
  resizeHandle.addEventListener("lostpointercapture", (event) => {
    if (event.pointerId !== resizeDrag?.pointerId) return;
    resizeDrag = null;
    savePanelSize();
  });
  resizeHandle.addEventListener("keydown", (event) => {
    const step = event.shiftKey ? 48 : 16;
    const moves = new Map([
      ["ArrowLeft", { x: -step, y: 0 }],
      ["ArrowRight", { x: step, y: 0 }],
      ["ArrowUp", { x: 0, y: -step }],
      ["ArrowDown", { x: 0, y: step }],
    ]);
    const delta = moves.get(event.key);
    if (!delta) return;
    event.preventDefault();
    const { width, height } = panel.getBoundingClientRect();
    const direction = resizeDirections();
    resizePanel({
      width: width + delta.x * direction.x,
      height: height + delta.y * direction.y,
    });
    savePanelSize();
  });

  /** Move one element to a dragged position, clamped to the viewport. */
  function setAnchor(kind: AnchorKind, next: DevToolsAnchor, element: HTMLElement): void {
    const rect = element.getBoundingClientRect();
    const clamped = clampAnchor(
      next,
      window.innerWidth,
      window.innerHeight,
      rect.width,
      rect.height,
    );
    if (kind === "launch") launchAnchor = clamped;
    else panelAnchor = clamped;
    placeAll();
  }

  function resetAnchor(): void {
    launchAnchor = null;
    panelAnchor = null;
    writeAnchor("launch", null);
    writeAnchor("panel", null);
    placeAll();
  }

  /**
   * Make `handle` drag `element` around.
   *
   * A pointer that moves less than a few pixels counts as a click instead of a drag,
   * so the floating button still opens the panel and the header buttons stay usable;
   * controls inside the handle never start a drag at all.
   */
  function makeDraggable(
    handle: HTMLElement,
    element: HTMLElement,
    kind: AnchorKind,
    onTap?: () => void,
  ): void {
    handle.addEventListener("pointerdown", (event: PointerEvent) => {
      if (event.button !== 0) return;
      /*
       * Controls inside the handle keep their own behaviour (a header tab must not turn
       * into a drag), but the handle itself is draggable even when it *is* a button —
       * otherwise the launcher could only be grabbed by its padding, not by its label.
       */
      const control = (event.target as HTMLElement | null)?.closest(
        "button, input, select, textarea, label, a, .tabs",
      );
      if (control && control !== handle) return;
      const rect = element.getBoundingClientRect();
      const start = {
        x: event.clientX,
        y: event.clientY,
        left: rect.left,
        top: rect.top,
      };
      let moved = false;
      const onMove = (move: PointerEvent) => {
        const dx = move.clientX - start.x;
        const dy = move.clientY - start.y;
        if (!moved && Math.abs(dx) + Math.abs(dy) < 4) return;
        moved = true;
        element.classList.add("dragging");
        setAnchor(kind, { x: start.left + dx, y: start.top + dy }, element);
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        element.classList.remove("dragging");
        if (!moved) {
          onTap?.();
          return;
        }
        // Remember the drag so the `click` the browser fires afterwards is ignored.
        lastDragAt = performance.now();
        writeAnchor(kind, kind === "launch" ? launchAnchor : panelAnchor);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      event.preventDefault();
    });
  }

  // The floating button is itself the drag handle; tapping it opens the panel.
  makeDraggable(launch, launch, "launch", () => toggle(true));
  // A resized window (or a phone rotating) must not leave the overlay off screen.
  function onViewportResize(): void {
    applyPanelSize();
    if (panelAnchor && !panel.hidden) {
      panelAnchor = clampAnchor(
        panelAnchor,
        window.innerWidth,
        window.innerHeight,
        panel.getBoundingClientRect().width,
        panel.getBoundingClientRect().height,
      );
    }
    if (launchAnchor) {
      launchAnchor = clampAnchor(
        launchAnchor,
        window.innerWidth,
        window.innerHeight,
        launch.getBoundingClientRect().width,
        launch.getBoundingClientRect().height,
      );
    }
    placeAll();
  }
  window.addEventListener("resize", onViewportResize);
  onViewportResize();

  /** Batched re-render: frames can arrive dozens of times per second. */
  function schedule(): void {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      // 面板重绘会替换 DOM；选择语言期间让原生下拉框保持焦点和打开状态。
      if (shadow.activeElement?.matches(".setting-language")) return;
      render();
    });
  }

  function toggle(next: boolean): void {
    open = next;
    panel.hidden = !open;
    launch.hidden = open;
    if (open) {
      onViewportResize();
      render();
    }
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

  /** Read an exported session file and replace the history with it. */
  async function importSession(file: File): Promise<void> {
    try {
      const parsed = JSON.parse(await file.text()) as {
        settings?: Partial<DevToolsSettings>;
        events?: ActivityEvent[];
        logs?: LogLine[];
      };
      store.importSession(parsed);
      selectedId = null;
      render();
    } catch {
      // A malformed file must not break the panel; nothing changes.
    }
  }

  /**
   * Download the captured session as JSON.
   *
   * Shared by the header button, the Settings tab and Ctrl/Cmd+E so all three produce
   * exactly the same file.
   */
  function exportSession(): void {
    const snapshot = store.exportSession();
    const blob = new Blob([JSON.stringify(snapshot, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `vultro-devtools-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    link.click();
    URL.revokeObjectURL(url);
  }

  function renderHeader(): HTMLElement {
    const header = el("div", "header");
    // The header is the panel's drag handle (its buttons still work: a pointer that
    // does not move is treated as a click).
    header.title = text.movePanel;
    makeDraggable(header, panel, "panel");
    header.append(el("span", "title", "Vultro DevTools"));
    const tabs = el("div", "tabs");
    tabs.addEventListener(
      "wheel",
      (event) => {
        if (
          event.ctrlKey ||
          event.deltaX ||
          !event.deltaY ||
          tabs.scrollWidth <= tabs.clientWidth
        )
          return;
        const step =
          event.deltaMode === WheelEvent.DOM_DELTA_LINE
            ? 16
            : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
              ? tabs.clientWidth
              : 1;
        event.preventDefault();
        tabs.scrollLeft += event.deltaY * step;
      },
      { passive: false },
    );
    /*
     * Counts on the tabs, like the official bar: Activity counts recorded events,
     * Subscriptions counts the live queries the client holds right now. The two
     * numbers differ by design (history vs current state), which the badges make
     * explicit instead of leaving it to guesswork.
     */
    const counts = store.counts();
    const entries: Array<[typeof tab, string, number]> = [
      [
        "activity",
        text.activity,
        counts.query + counts.mutation + counts.action + counts.connect,
      ],
      ["subscriptions", text.subscriptions, store.subscriptions().length],
      ["performance", text.performance, 0],
      ["logs", text.logs, store.logs().length],
      ["settings", text.settings, 0],
    ];
    for (const [value, label, count] of entries) {
      const button = el("button", "tab");
      button.type = "button";
      button.append(el("span", undefined, label));
      if (count > 0) button.append(el("span", "tab-count", String(count)));
      button.dataset.active = String(tab === value);
      button.dataset.tab = value;
      button.addEventListener("click", () => {
        tab = value;
        // A tab switch replaces the whole body, so any hovered row is gone.
        hoveredId = null;
        hideHoverCard();
        render();
      });
      tabs.append(button);
    }
    header.append(tabs, el("span", "spacer"));
    const { paused } = store.getSettings();
    // Recording state: the dot alone (tooltip explains it), so the header stays icon
    // sized like the official bar rather than a row of text buttons.
    const status = el("span", `status${paused ? " paused" : ""}`);
    status.title = paused ? text.paused : text.recording;
    status.setAttribute("aria-label", paused ? text.paused : text.recording);
    status.append(el("span", `dot${paused ? " paused" : ""}`));
    const pause = iconButton(
      paused ? "play" : "pause",
      paused ? text.resume : text.pause,
      () => {
        store.updateSettings({ paused: !store.getSettings().paused });
        render();
      },
    );
    const exportButton = iconButton("download", text.exportSession, exportSession);
    const clear = iconButton("clear", text.clearEvents, () => {
      store.clear();
      selectedId = null;
      render();
    });
    const close = iconButton("close", text.close, () => toggle(false));
    header.append(status, pause, exportButton, clear, close);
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
    section(text.path, event.path);
    section(
      text.trigger,
      event.trigger === "update"
        ? text.liveUpdate(event.updates ?? 0)
        : event.kind === "query"
          ? text.queryRequest
          : text[event.kind].toLowerCase(),
    );
    section(text.args, event.args);
    if (event.error !== undefined) section(text.error, event.error);
    section(text.result, event.result);
    if (event.logs.length > 0) section(text.logs, event.logs.join("\n"));
    return detail;
  }

  /**
   * Render call args the way the official overlay does.
   *
   * The wire format always wraps a call's arguments in an array; the official panel
   * prints the single object compactly (`({text: "hi"})`) instead of raw JSON, so
   * this converts the common case and leaves everything else to `preview`.
   */
  function formatArgs(args: unknown, max = 60): string {
    if (Array.isArray(args) && args.length === 1) {
      const [first] = args;
      if (first && typeof first === "object" && !Array.isArray(first)) {
        const entries = Object.entries(first as Record<string, unknown>).map(
          ([key, value]) =>
            `${key}: ${typeof value === "string" ? JSON.stringify(value) : preview(value, max)}`,
        );
        return `({${entries.join(", ")}})`;
      }
    }
    return preview(args, max);
  }

  /**
   * Hover preview card for an activity row.
   *
   * The official panel shows a compact card on hover (status, timing, ARGS and
   * RESULT with byte sizes) so a row can be inspected without opening the detail
   * pane. It is a single fixed-position element reused across rows; the caller only
   * fills it and places it near the row.
   */
  /**
   * References to the hover card's parts, created once and then only updated.
   */
  interface HoverCardRefs {
    root: HTMLElement;
    badge: HTMLElement;
    path: HTMLElement;
    status: HTMLElement;
    age: HTMLElement;
    updates: HTMLElement;
    duration: HTMLElement;
    queryId: HTMLElement;
    sections: Record<
      "args" | "error" | "result" | "logs",
      { block: HTMLElement; title: HTMLElement; size: HTMLElement; pre: HTMLElement }
    >;
  }

  /**
   * Build the hover card once.
   *
   * The card lives for the whole session: moving between rows only updates text
   * nodes, toggles sections and animates the box. Rebuilding it per hover (the
   * previous implementation) threw away a dozen nodes on every row the pointer
   * crossed, which is what made the cursor feel sticky on a busy list.
   */
  function createHoverCard(): HoverCardRefs {
    const root = el("div", "hover-card");
    root.hidden = true;

    const header = el("div", "hover-header");
    const badge = el("span", "type-icon");
    const path = el("span", "hover-path");
    const status = el("span", "hover-status");
    header.append(badge, path, status);

    const metaRow = el("div", "hover-meta");
    const age = el("span");
    const updates = el("span");
    const duration = el("span");
    const queryId = el("span");
    metaRow.append(age, updates, duration, queryId);

    const makeSection = () => {
      const block = el("div", "hover-block");
      const heading = el("div", "hover-section");
      const title = el("span");
      const size = el("span", "hover-size");
      heading.append(title, size);
      const pre = el("pre", "hover-pre");
      block.append(heading, pre);
      block.hidden = true;
      return { block, title, size, pre };
    };
    const sections = {
      args: makeSection(),
      error: makeSection(),
      result: makeSection(),
      logs: makeSection(),
    };

    root.append(
      header,
      metaRow,
      sections.args.block,
      sections.error.block,
      sections.result.block,
      sections.logs.block,
    );
    return { root, badge, path, status, age, updates, duration, queryId, sections };
  }

  /** Write one value into a section, hiding the block when there is nothing to show. */
  function fillSection(
    section: { block: HTMLElement; size: HTMLElement; pre: HTMLElement },
    value: unknown,
  ): void {
    if (value === undefined) {
      section.block.hidden = true;
      return;
    }
    const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
    section.block.hidden = false;
    section.size.textContent = formatBytes(payloadSize(value) ?? text.length);
    section.pre.textContent = text;
  }

  /** Refresh the shared card's contents for one event (no DOM creation). */
  function fillHoverCard(card: HoverCardRefs, event: ActivityEvent): void {
    card.badge.textContent = event.kind.slice(0, 1).toUpperCase();
    card.badge.className = `type-icon ${event.trigger === "update" ? "query" : event.kind}`;
    card.path.textContent = event.path;
    card.status.textContent =
      event.status === "error"
        ? `✕ ${text.error.toUpperCase()}`
        : event.status === "pending"
          ? `… ${text.pending}`
          : `✓ ${text.success}`;
    card.status.className = `hover-status ${event.status}`;
    card.age.textContent = relativeTime(event.startedAt, text);
    card.updates.textContent =
      event.trigger === "update" ? text.updates(event.updates ?? 0) : "";
    card.updates.hidden = event.trigger !== "update";
    card.duration.textContent =
      event.durationMs === null ? "" : durationOf(event.durationMs);
    card.duration.hidden = event.durationMs === null;
    card.queryId.textContent =
      event.kind === "query" && event.key !== null ? `Q${event.key}` : "";
    card.queryId.hidden = event.kind !== "query" || event.key === null;
    fillSection(card.sections.args, event.args);
    fillSection(card.sections.error, event.error);
    fillSection(card.sections.result, event.result);
    fillSection(
      card.sections.logs,
      event.logs.length > 0 ? event.logs.join("\n") : undefined,
    );
  }

  /**
   * Show the card for one row.
   *
   * Position: just outside the panel — 10px to the left or right of it, whichever side
   * has more room — so the card never covers the row it describes. The move between
   * rows is animated (CSS transition on `left` / `top`), except for the first
   * appearance, where the card must not fly in from its previous spot.
   */
  function showHoverCard(event: ActivityEvent, row: HTMLElement): void {
    const card = hoverCard.root;
    fillHoverCard(hoverCard, event);
    hoveredRow = row;
    /*
     * Showing it is enough for the first appearance: with no previous inline
     * `left`/`top` there is nothing to transition from, so it pops in place. Later
     * moves between rows animate through the CSS transition on the card.
     */
    card.hidden = false;

    const cardRect = card.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    const gap = 10;
    const margin = 8;
    const roomRight = window.innerWidth - panelRect.right;
    const roomLeft = panelRect.left;
    const side = roomRight >= roomLeft ? "right" : "left";
    const preferred =
      side === "right" ? panelRect.right + gap : panelRect.left - cardRect.width - gap;
    const left = Math.min(
      Math.max(margin, preferred),
      Math.max(margin, window.innerWidth - cardRect.width - margin),
    );
    const top = Math.min(
      Math.max(margin, rowRect.top - 4),
      Math.max(margin, window.innerHeight - cardRect.height - margin),
    );
    card.style.left = `${left}px`;
    card.style.top = `${top}px`;
    card.dataset.side = side;
  }
  function hideHoverCard(): void {
    hoverCard.root.hidden = true;
    hoveredRow = null;
  }

  /** Whether a viewport point is inside a rectangle (with a small tolerance). */
  function inside(rect: DOMRect, x: number, y: number, slack = 2): boolean {
    return (
      x >= rect.left - slack &&
      x <= rect.right + slack &&
      y >= rect.top - slack &&
      y <= rect.bottom + slack
    );
  }

  /**
   * Drop the card as soon as the pointer is no longer on its row.
   *
   * A window-level listener is the safety net for the cases the list's own events
   * miss: the row being replaced by a re-render, the pointer leaving the window, or
   * the panel body being rebuilt. The card itself stays usable (moving onto it keeps
   * it open so its content can be scrolled).
   */
  function trackPointer(): void {
    window.addEventListener(
      "pointermove",
      (event: PointerEvent) => {
        if (hoverCard.root.hidden) return;
        const { clientX: x, clientY: y } = event;
        if (hoveredRow && inside(hoveredRow.getBoundingClientRect(), x, y)) return;
        if (inside(hoverCard.root.getBoundingClientRect(), x, y)) return;
        hideHoverCard();
        hoveredId = null;
      },
      { passive: true },
    );
    // Leaving the window entirely fires pointerleave on the document, not on the row.
    document.addEventListener("pointerleave", () => {
      hideHoverCard();
      hoveredId = null;
    });
    window.addEventListener("blur", () => {
      hideHoverCard();
      hoveredId = null;
    });
  }

  /**
   * Re-apply the hover card after a re-render.
   *
   * Rows are recreated on every batch of frames. Without this the card would either
   * vanish while the pointer still rests on the row, or stay on screen after the
   * pointer left (the removed element never fires `mouseleave`).
   */
  function syncHoverCard(list: HTMLElement): void {
    if (hoveredId === null) {
      hideHoverCard();
      return;
    }
    const row = list.querySelector<HTMLElement>(`[data-event-id="${hoveredId}"]`);
    const event = row
      ? store.activity().find((item) => item.id === hoveredId)
      : undefined;
    if (!row || !event) {
      hoveredId = null;
      hideHoverCard();
      return;
    }
    showHoverCard(event, row);
  }
  function renderActivity(): HTMLElement {
    const body = el("div", "body");
    const events = store.activity().filter(matches);
    const list = el("div", `list${selectedId === null ? "" : " with-detail"}`);
    if (events.length === 0) {
      list.append(el("div", "empty", text.emptyActivity));
    }
    for (const event of events) {
      const row = el("div", "row");
      row.dataset.selected = String(selectedId === event.id);
      // A live query push is labelled "update" so it cannot be mistaken for a new
      // request, and its duration is the gap since the previous result.
      const isUpdate = event.trigger === "update";
      const duration = el(
        "span",
        `duration${event.status === "pending" ? " status-pending" : ""}`,
        // Live pushes have no request of their own: the official column prints
        // "Net 0ms" for them. The gap since the previous result stays in the tooltip.
        isUpdate
          ? text.netDuration("0ms")
          : event.durationMs === null
            ? "—"
            : text.netDuration(durationOf(event.durationMs)),
      );
      if (isUpdate && event.durationMs !== null) {
        duration.title = text.sinceResult(
          durationOf(event.durationMs),
          event.updates ?? 0,
        );
      }
      // Path cell: name plus the args preview, which is how the official row makes
      // two calls to the same function distinguishable at a glance.
      const pathCell = el(
        "span",
        `path${event.status === "error" ? " status-error" : ""}`,
      );
      pathCell.append(el("span", undefined, event.path));
      if (event.args !== undefined) {
        pathCell.append(el("span", "args", ` ${formatArgs(event.args)}`));
      }
      // Meta cell: `↻N ↓bytes` followed by the timestamp, right-aligned like the
      // official row (`↻2 ↓3.0KB 13:51:12.222`).
      const meta = el("span", "row-meta");
      if (event.kind === "query" && event.updates) {
        meta.append(el("span", "row-updates", `↻${event.updates}`));
      }
      if (event.bytes !== undefined) {
        meta.append(el("span", "row-bytes", `↓${formatBytes(event.bytes)}`));
      }
      meta.append(duration, el("span", "time", timeOf(event.startedAt)));

      // Type icon in a coloured square plus a status dot, like the official list.
      const icon = el(
        "span",
        `type-icon ${isUpdate ? "query" : event.kind}`,
        event.kind.slice(0, 1).toUpperCase(),
      );
      if (isUpdate) icon.title = text.liveUpdate(event.updates ?? 0);
      const dot = el(
        "span",
        `row-dot ${event.status}`,
        event.status === "error" ? "●" : event.status === "pending" ? "●" : "●",
      );
      row.append(icon, dot, pathCell, meta);
      row.addEventListener("click", () => {
        selectedId = selectedId === event.id ? null : event.id;
        render();
      });
      // Hover preview, like the official card: inspect args/result without a click.
      row.dataset.eventId = String(event.id);
      list.append(row);
    }
    /*
     * Hover is handled once on the list rather than per row: rows are recreated on
     * every batch of frames, and listeners on removed elements never fire, which is
     * what left the card on screen after the pointer moved away.
     */
    list.addEventListener("mousemove", (move: MouseEvent) => {
      const target = move.target as HTMLElement | null;
      const row = target?.closest<HTMLElement>(".row[data-event-id]") ?? null;
      const id = row ? Number(row.dataset.eventId) : null;
      if (id === hoveredId) return;
      hoveredId = id;
      if (!row || id === null) {
        hideHoverCard();
        return;
      }
      const event = store.activity().find((item) => item.id === id);
      if (event) showHoverCard(event, row);
    });
    // Leaving the list (or scrolling, which moves the rows under the pointer) drops
    // the card; it comes back on the next hover.
    list.addEventListener("mouseleave", () => {
      hoveredId = null;
      hideHoverCard();
    });
    list.addEventListener("scroll", () => {
      hoveredId = null;
      hideHoverCard();
    });
    body.append(list);
    const selected = events.find((event) => event.id === selectedId);
    if (selected) body.append(renderDetail(selected));
    syncHoverCard(list);
    return body;
  }

  /**
   * Subscriptions tab.
   *
   * The official panel groups live queries behind ALL / ACTIVE / ERRORS filters and
   * shows, per row, the query id, path, args, update count and how long ago the last
   * result arrived. Expanding a row reveals the args and current value with sizes.
   */
  function renderSubscriptions(): HTMLElement {
    const body = el("div", "body");
    const all = store.subscriptions();
    const filters: Array<["all" | "active" | "errors", string, number, string]> = [
      ["all", text.all.toUpperCase(), all.length, text.allSubscriptions],
      [
        "active",
        text.active,
        all.filter((item) => item.error === null).length,
        text.healthySubscriptions,
      ],
      [
        "errors",
        text.errors,
        all.filter((item) => item.error !== null).length,
        text.failingSubscriptions,
      ],
    ];
    const toolbar = el("div", "toolbar");
    for (const [value, label, count, title] of filters) {
      const chip = el("button", "chip", `${label} ${count}`);
      chip.type = "button";
      chip.title = title;
      chip.dataset.active = String(subFilter === value);
      chip.addEventListener("click", () => {
        subFilter = value;
        render();
      });
      toolbar.append(chip);
    }
    // The tab body is a flex row (list + detail pane), so the toolbar and the list
    // need their own column; appending them directly put the chips in a side rail.
    const column = el("div", "tab-column");
    column.append(toolbar);
    const list = el("div", "list");
    const visible = all.filter((item) =>
      subFilter === "all"
        ? true
        : subFilter === "active"
          ? item.error === null
          : item.error !== null,
    );
    if (visible.length === 0) list.append(el("div", "empty", text.emptySubscriptions));
    for (const subscription of visible) {
      const expanded = expandedSubscription === subscription.queryId;
      const row = el("div", "row subscription");
      row.dataset.selected = String(expanded);
      row.append(
        el("span", "time", `Q${subscription.queryId}`),
        el(
          "span",
          `badge query${subscription.error ? " status-error" : ""}`,
          (subscription.error ? text.error : text.active).toLowerCase(),
        ),
        el("span", "path", subscription.path),
        el(
          "span",
          "duration",
          `↻${subscription.updates} ${
            subscription.lastAt === null ? "" : relativeTime(subscription.lastAt, text)
          } ${expanded ? "▾" : "▸"}`,
        ),
      );
      row.addEventListener("click", () => {
        expandedSubscription = expanded ? null : subscription.queryId;
        render();
      });
      list.append(row);
      if (!expanded) continue;
      const argsText = JSON.stringify(subscription.args ?? {});
      const valueText = JSON.stringify(subscription.lastValue ?? null, null, 2);
      list.append(
        el("div", "sub-detail"),
        el(
          "h4",
          "sub-heading",
          `${text.args.toUpperCase()} ${formatBytes(payloadSize(argsText) ?? 0)}`,
        ),
        el("pre", "sub-pre", argsText),
        el(
          "h4",
          "sub-heading",
          `${text.currentValue} ${formatBytes(payloadSize(valueText) ?? 0)}`,
        ),
        el("pre", "sub-pre", valueText),
      );
      if (subscription.error)
        list.append(el("pre", "sub-pre status-error", subscription.error));
    }
    column.append(list);
    body.append(column);
    return body;
  }

  /**
   * Performance tab.
   *
   * Mirrors the official layout: a totals line with percentages, a per-kind latency
   * table (AVG / P50 / P90 / P95 / P99), a per-function table (calls, average, p95,
   * errors) and a ranked slowest-operations list.
   */
  function renderPerformance(): HTMLElement {
    const body = el("div", "body");
    const list = el("div", "list performance");
    const counts = store.counts();
    const total = counts.query + counts.mutation + counts.action + counts.connect;
    const percent = (value: number) =>
      total === 0 ? "0" : ((value / total) * 100).toFixed(0);
    const errors =
      store.errorsOf("query") + store.errorsOf("mutation") + store.errorsOf("action");
    list.append(
      el(
        "div",
        "perf-summary",
        text.performanceTotals(
          total,
          `Q: ${counts.query} (${percent(counts.query)}%) · M: ${counts.mutation} (${percent(counts.mutation)}%) · A: ${counts.action} (${percent(counts.action)}%) · C: ${counts.connect} (${percent(counts.connect)}%)`,
          errors,
        ),
      ),
    );

    // 60-second latency strip, like the official `LATENCY (60S WINDOW)` block.
    list.append(el("h4", "perf-heading", text.latencyHeading));
    const spark = el("div", "spark-rows");
    for (const [kind, label] of [
      ["all", text.all],
      ["query", text.query],
      ["mutation", text.mutation],
      ["action", text.action],
    ] as Array<[ActivityKind | "all", string]>) {
      const samples = store.latencySamples(kind, 60);
      const latest = [...samples].reverse().find((value) => value !== null) ?? null;
      const row = el("div", "spark-row");
      row.append(
        el("span", "spark-label", label),
        sparkline(samples, text),
        el("span", "spark-value", durationOf(latest)),
      );
      row.title = text.latencyHintOverTime(durationOf(latest));
      spark.append(row);
    }
    list.append(spark);

    const table = el("div", "perf-table");
    table.append(
      el(
        "div",
        "perf-row header-row",
        [text.type, text.average, "P50", "P90", "P95", "P99"].map((label) =>
          el("span", undefined, label),
        ),
      ),
    );
    // Connect frames have no round-trip, so their latency cells stay "—".
    for (const kind of ["query", "mutation", "action", "connect"] as ActivityKind[]) {
      table.append(
        el("div", "perf-row", [
          el("span", undefined, kind.slice(0, 1).toUpperCase()),
          el("span", undefined, durationOf(store.average(kind))),
          el("span", undefined, durationOf(store.percentile(kind, 50))),
          el("span", undefined, durationOf(store.percentile(kind, 90))),
          el("span", undefined, durationOf(store.percentile(kind, 95))),
          el("span", undefined, durationOf(store.percentile(kind, 99))),
        ]),
      );
    }
    list.append(table);

    list.append(el("h4", "perf-heading", text.byFunction));
    const byFunction = store.byFunction(20);
    if (byFunction.length === 0) list.append(el("div", "empty", text.emptyCalls));
    else {
      const functionTable = el("div", "perf-table functions");
      functionTable.append(
        el(
          "div",
          "perf-row header-row",
          [text.function, text.calls, text.average, "P95", text.errorColumn].map(
            (label) => el("span", undefined, label),
          ),
        ),
      );
      for (const entry of byFunction) {
        functionTable.append(
          el("div", "perf-row", [
            el("span", "path", `${entry.kind.slice(0, 1).toUpperCase()} ${entry.path}`),
            el("span", undefined, String(entry.calls)),
            el("span", undefined, durationOf(entry.average)),
            el("span", undefined, durationOf(entry.p95)),
            el(
              "span",
              entry.errors > 0 ? "status-error" : undefined,
              String(entry.errors),
            ),
          ]),
        );
      }
      list.append(functionTable);
    }

    list.append(el("h4", "perf-heading", text.slowest));
    const slowest = store.slowest(10);
    if (slowest.length === 0) list.append(el("div", "empty", text.emptyCompleted));
    for (const [index, event] of slowest.entries()) {
      const row = el("div", "row");
      row.append(
        el("span", "time", String(index + 1)),
        el("span", `badge ${event.kind}`, event.kind.slice(0, 1).toUpperCase()),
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

  /**
   * Logs tab.
   *
   * Levels come from the protocol's `[LEVEL]` prefix, so the same filters as the
   * official panel (All / Log / Info / Warn / Error) work, plus "Copy all" and an
   * auto-scroll switch that keeps the newest line in view.
   */
  function renderLogs(): HTMLElement {
    const body = el("div", "body");
    const toolbar = el("div", "toolbar");
    const all = store.logs();
    const levels: Array<[LogLevel | "all", string, number]> = [
      ["all", text.all, all.length],
      ["LOG", text.log, all.filter((entry) => entry.level === "LOG").length],
      ["INFO", text.info, all.filter((entry) => entry.level === "INFO").length],
      ["WARN", text.warn, all.filter((entry) => entry.level === "WARN").length],
      ["ERROR", text.error, all.filter((entry) => entry.level === "ERROR").length],
    ];
    for (const [value, label, count] of levels) {
      const chip = el("button", "chip", `${label} ${count}`);
      chip.type = "button";
      chip.dataset.active = String(logLevel === value);
      chip.addEventListener("click", () => {
        logLevel = value;
        render();
      });
      toolbar.append(chip);
    }
    toolbar.append(el("span", "spacer"));
    const copy = el("button", "action", text.copyAll(all.length));
    copy.type = "button";
    copy.addEventListener("click", () => {
      void navigator.clipboard
        .writeText(
          all.map((entry) => `${entry.level} ${entry.path}: ${entry.line}`).join("\n"),
        )
        .catch(() => undefined);
    });
    const auto = el(
      "button",
      "action",
      autoScroll ? text.autoScrollOn : text.autoScrollOff,
    );
    auto.type = "button";
    auto.addEventListener("click", () => {
      autoScroll = !autoScroll;
      render();
    });
    toolbar.append(copy, auto);
    // Toolbar above the list, inside a column: see renderSubscriptions.
    const column = el("div", "tab-column");
    column.append(toolbar);
    const list = el("div", "list");
    const visible = all
      .filter((entry) => (logLevel === "all" ? true : entry.level === logLevel))
      .filter((entry) => {
        if (!search) return true;
        const needle = search.toLowerCase();
        return (
          entry.line.toLowerCase().includes(needle) ||
          entry.path.toLowerCase().includes(needle)
        );
      });
    if (visible.length === 0) {
      list.append(el("div", "empty", text.emptyLogs));
    }
    for (const entry of visible) {
      const row = el("div", "row log");
      row.append(
        el("span", "time", timeOf(entry.at)),
        el(
          "span",
          `badge ${
            entry.level === "ERROR" || entry.level === "WARN" ? "status-error" : "query"
          }`,
          entry.level,
        ),
        el("span", "path", `${entry.path} · ${entry.line}`),
        el("span", "duration", ""),
      );
      list.append(row);
    }
    column.append(list);
    body.append(column);
    if (autoScroll) requestAnimationFrame(() => list.scrollTo({ top: 0 }));
    return body;
  }
  /**
   * Settings tab: recording controls and simulated network conditions.
   *
   * Everything here is stored in localStorage, so the developer's choices survive
   * a reload; the latency / jitter fields are what the official overlay offers for
   * "how does this UI behave on a slow connection?".
   */
  function renderSettings(): HTMLElement {
    const body = el("div", "body");
    const list = el("div", "list settings");
    const settings = store.getSettings();

    const languageRow = el("label", "setting");
    const language = el("select", "setting-language");
    for (const [value, label] of [
      ["auto", text.browserLanguage],
      ["en", "English"],
      ["zh", "简体中文"],
    ] as const) {
      const option = el("option");
      option.textContent = label;
      option.value = value;
      if (value !== "auto") option.lang = value;
      language.append(option);
    }
    language.value = localePreference;
    language.addEventListener("change", () => {
      const value = language.value;
      if (value !== "auto" && value !== "en" && value !== "zh") return;
      localePreference = value;
      writeStorage(LOCALE_STORAGE_KEY, value);
      updateLocale();
    });
    language.addEventListener("blur", schedule);
    languageRow.append(el("span", "setting-label", text.language), language);
    list.append(languageRow);

    const checkbox = (label: string, hint: string, key: keyof DevToolsSettings) => {
      const row = el("label", "setting");
      const input = el("input");
      input.type = "checkbox";
      input.checked = settings[key] === true;
      input.addEventListener("change", () => {
        store.updateSettings({ [key]: input.checked } as Partial<DevToolsSettings>);
        render();
      });
      row.append(
        input,
        el("span", "setting-label", label),
        el("span", "setting-hint", hint),
      );
      list.append(row);
    };

    const number = (
      label: string,
      hint: string,
      key: "maxEvents" | "latencyMs" | "jitterMs",
      min: number,
      step: number,
    ) => {
      const row = el("label", "setting");
      const input = el("input", "setting-number");
      input.type = "number";
      input.min = String(min);
      input.step = String(step);
      input.value = String(settings[key]);
      input.addEventListener("change", () => {
        const value = Number(input.value);
        if (!Number.isFinite(value)) return;
        store.updateSettings({ [key]: value });
        render();
      });
      row.append(
        el("span", "setting-label", label),
        input,
        el("span", "setting-hint", hint),
      );
      list.append(row);
    };

    checkbox(text.pause, text.pauseHint, "paused");
    checkbox(text.persist, text.persistHint, "persistEvents");
    checkbox(text.captureLogs, text.captureLogsHint, "captureLogs");
    checkbox(text.autoPause, text.autoPauseHint, "autoPauseOnError");
    number(text.maxEvents, text.maxEventsHint, "maxEvents", 50, 50);
    number(text.latency, text.latencyHint, "latencyMs", 0, 50);
    number(text.jitter, text.jitterHint, "jitterMs", 0, 10);
    // Session: export / import / clear, exactly like the official SESSION block.
    const sessionRow = el("div", "setting");
    const exportButton = el("button", "action", text.export);
    exportButton.type = "button";
    exportButton.addEventListener("click", exportSession);
    const importInput = el("input");
    importInput.type = "file";
    importInput.accept = "application/json";
    importInput.hidden = true;
    const importButton = el("button", "action", text.import);
    importButton.type = "button";
    importButton.addEventListener("click", () => importInput.click());
    importInput.addEventListener("change", () => {
      const file = importInput.files?.[0];
      if (file) void importSession(file);
      importInput.value = "";
    });
    const clearButton = el("button", "action", text.clear);
    clearButton.type = "button";
    clearButton.addEventListener("click", () => {
      store.clear();
      selectedId = null;
      render();
    });
    sessionRow.append(
      el("span", "setting-label", text.session),
      exportButton,
      importButton,
      clearButton,
      el("span", "setting-hint", text.sessionHint),
    );
    list.append(sessionRow, importInput);

    // Shortcuts, mirroring the official list (Ctrl/Cmd+E and Ctrl/Cmd+P are wired in onKeyDown).
    const shortcuts = el("div", "setting");
    const keys = el("div", "shortcuts");
    for (const [key, label] of [
      ["Ctrl/Cmd + Shift + D", text.toggle],
      ["Ctrl/Cmd + K", text.focusSearch],
      ["Ctrl/Cmd + E", text.exportSession],
      ["Ctrl/Cmd + P", text.pauseResume],
    ]) {
      keys.append(el("kbd", undefined, key), el("span", "setting-hint", label));
    }
    shortcuts.append(el("span", "setting-label", text.shortcuts), keys);
    list.append(shortcuts);
    list.append(
      el("div", "setting", [
        el("span", "setting-label", text.about),
        el("span", "setting-hint", "Vultro DevTools · @vultro/devtools"),
      ]),
    );
    // Time travel: save the current history and restore it later.
    const snapshots = store.snapshots();
    const travelRow = el("div", "setting");
    const saveSnapshot = el("button", "action", text.saveSnapshot);
    saveSnapshot.type = "button";
    saveSnapshot.disabled = store.activity().length === 0;
    if (saveSnapshot.disabled) saveSnapshot.title = text.nothingRecorded;
    saveSnapshot.addEventListener("click", () => {
      store.saveSnapshot();
      render();
    });
    travelRow.append(
      el("span", "setting-label", text.timeTravel),
      saveSnapshot,
      el("span", "setting-hint", text.savedSnapshots(snapshots.length)),
    );
    list.append(travelRow);

    const snapshotList = el("div", "snapshot-list");
    if (snapshots.length === 0) {
      snapshotList.append(el("span", "setting-hint", text.emptySnapshots));
    }
    for (const snapshot of snapshots) {
      const row = el("div", "snapshot-row");
      const restore = el("button", "action", text.restore);
      restore.type = "button";
      restore.addEventListener("click", () => {
        if (!store.restoreSnapshot(snapshot.id)) return;
        selectedId = null;
        render();
      });
      const remove = el("button", "action", text.delete);
      remove.type = "button";
      remove.addEventListener("click", () => {
        store.deleteSnapshot(snapshot.id);
        render();
      });
      // 用快照里的事件数重新生成文案，切换语言不需要迁移已保存的快照。
      const label = Array.isArray(snapshot.events)
        ? text.snapshotEvents(snapshot.events.length)
        : snapshot.label;
      row.append(
        el(
          "span",
          "snapshot-label",
          `#${snapshot.id} · ${new Date(snapshot.at).toLocaleTimeString(locale)} · ${label}`,
        ),
        restore,
        remove,
      );
      snapshotList.append(row);
    }
    list.append(snapshotList);

    const resetRow = el("div", "setting");
    const reset = el("button", "action", text.resetPosition);
    reset.type = "button";
    reset.addEventListener("click", () => {
      resetAnchor();
      render();
    });
    resetRow.append(
      el("span", "setting-label", text.panelPosition),
      reset,
      el("span", "setting-hint", text.resetPositionHint),
    );
    list.append(resetRow);
    list.append(el("p", "setting-hint", text.simulationHint));
    body.append(list);
    return body;
  }
  function render(): void {
    // 实时事件会重绘标题栏，保留标签滚动位置和键盘焦点。
    const tabsScroll = panelContent.querySelector<HTMLElement>(".tabs")?.scrollLeft ?? 0;
    const focusedTab =
      shadow.activeElement?.closest<HTMLButtonElement>(".tabs .tab")?.dataset.tab;
    const focusedLanguage = shadow.activeElement?.matches(".setting-language");
    panelContent.replaceChildren();
    const header = renderHeader();
    panelContent.append(header);
    const tabs = header.querySelector<HTMLElement>(".tabs");
    if (tabs) tabs.scrollLeft = tabsScroll;
    if (focusedTab)
      header
        .querySelector<HTMLButtonElement>(`[data-tab="${focusedTab}"]`)
        ?.focus({ preventScroll: true });
    if (tab === "activity") {
      const toolbar = el("div", "toolbar");
      const counts = store.counts();
      const errors = store.activity().filter((event) => event.status === "error").length;
      // Type + error filters with counts, like the official bar (All / Q / M / A / C / E).
      // Letters + counts, like the official bar: ALL / Q / M / A / C / E.
      const filters: Array<["all" | ActivityKind | "error", string, number, string]> = [
        [
          "all",
          text.all.toUpperCase(),
          counts.query + counts.mutation + counts.action + counts.connect,
          text.allEvents,
        ],
        ["query", "Q", counts.query, text.queryResults],
        ["mutation", "M", counts.mutation, text.mutations],
        ["action", "A", counts.action, text.actions],
        ["connect", "C", counts.connect, text.handshakes],
        ["error", "E", errors, text.errorEvents],
      ];
      for (const [value, label, count, title] of filters) {
        const chip = el("button", "chip", `${label} ${count}`);
        chip.type = "button";
        chip.title = title;
        chip.dataset.active = String(filter === value);
        chip.addEventListener("click", () => {
          filter = value;
          render();
        });
        toolbar.append(chip);
      }
      const input = el("input", "search");
      input.type = "search";
      input.placeholder = text.search;
      input.value = search;
      input.addEventListener("input", () => {
        search = input.value;
        const caret = input.selectionStart;
        render();
        // render() 重建整个 panel；把焦点和光标放回搜索框，否则输入第二个字符就丢失焦点。
        const next = shadow.querySelector<HTMLInputElement>(".search");
        if (next) {
          next.focus();
          if (caret !== null) next.setSelectionRange(caret, caret);
        }
      });
      toolbar.append(input);
      panelContent.append(toolbar);
      panelContent.append(renderActivity());
    } else if (tab === "subscriptions") {
      panelContent.append(renderSubscriptions());
    } else if (tab === "performance") {
      panelContent.append(renderPerformance());
    } else if (tab === "settings") {
      panelContent.append(renderSettings());
      if (focusedLanguage) {
        panelContent
          .querySelector<HTMLSelectElement>(".setting-language")
          ?.focus({ preventScroll: true });
      }
    } else {
      panelContent.append(renderLogs());
    }
    const counts = store.counts();
    dot.className =
      counts.query + counts.mutation + counts.action > 0 ? "dot" : "dot idle";
  }

  /** 语言切换只刷新界面；保留当前标签、录制数据与 WebSocket 监听。 */
  function updateLocale(): void {
    locale = browserOrSelectedLocale();
    text = devToolsMessages[locale];
    applyLocale();
    render();
  }

  /** 浏览器运行中改变语言偏好时，仅跟随自动模式。 */
  function onBrowserLanguageChange(): void {
    if (localePreference === "auto" && locale !== browserOrSelectedLocale())
      updateLocale();
  }

  function onKeyDown(event: KeyboardEvent): void {
    // Toggle: Ctrl/Cmd+Shift+D, the same shortcut the official overlay documents.
    if (
      (event.metaKey || event.ctrlKey) &&
      event.shiftKey &&
      event.key.toLowerCase() === "d"
    ) {
      event.preventDefault();
      toggle(!open);
      return;
    }
    if (!open) return;
    // Export: Ctrl/Cmd+E downloads the session, like the official shortcut.
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "e") {
      event.preventDefault();
      exportSession();
      return;
    }
    // Pause / resume: Ctrl/Cmd+P.
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "p") {
      event.preventDefault();
      store.updateSettings({ paused: !store.getSettings().paused });
      render();
      return;
    }
    // Search: Ctrl/Cmd+K focuses the field (the placeholder advertises it).
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
      const input = shadow.querySelector<HTMLInputElement>(".search");
      if (input) {
        event.preventDefault();
        input.focus();
        input.select();
      }
      return;
    }
    // 下拉框使用 Esc 和方向键操作选项，不让活动列表拦截这些按键。
    if (shadow.activeElement?.matches(".setting-language")) return;
    if (event.key === "Escape") {
      event.preventDefault();
      if (selectedId !== null) {
        selectedId = null;
        render();
      } else {
        toggle(false);
      }
      return;
    }
    // Navigation: arrows walk the visible rows (Enter is the row click itself).
    if (
      !event.defaultPrevented &&
      (event.key === "ArrowDown" || event.key === "ArrowUp")
    ) {
      const visible = store.activity().filter(matches);
      if (visible.length === 0) return;
      event.preventDefault();
      const index = visible.findIndex((item) => item.id === selectedId);
      const next =
        event.key === "ArrowDown"
          ? (visible[Math.min(visible.length - 1, index + 1)] ?? visible[0])
          : (visible[Math.max(0, index - 1)] ?? visible[0]);
      selectedId = next?.id ?? null;
      render();
      shadow
        .querySelector('.row[data-selected="true"]')
        ?.scrollIntoView({ block: "nearest" });
    }
  }

  launch.addEventListener("click", () => {
    // A pointer drag also emits `click` on the button; opening the panel after the
    // user just moved it is wrong. Keyboard activation has no preceding drag.
    if (performance.now() - lastDragAt < 350) return;
    toggle(true);
  });
  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("languagechange", onBrowserLanguageChange);
  trackPointer();
  /*
   * Debug handle: the official overlay keeps its store on the page too, and it makes
   * comparisons ("why does my panel show 6 events and yours 3?") checkable from the
   * console instead of by counting DOM rows.
   */
  (window as unknown as Record<string, unknown>).__vultroDevTools = {
    store,
    open: () => toggle(true),
  };
  document.documentElement.append(host);
  render();

  return () => {
    window.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("languagechange", onBrowserLanguageChange);
    window.removeEventListener("resize", onViewportResize);
    if (frame) cancelAnimationFrame(frame);
    unsubscribe();
    host.remove();
  };
}

/*
 * Auto-mount when the module is loaded from the injected URL.
 *
 * The Vite plugin appends `?position=`, so a page load with that query mounts the
 * overlay; importing `@vultro/devtools/client` (no query) only exposes the API.
 * Vite also loads the message catalog imported by this module.
 */
const moduleUrl =
  typeof import.meta !== "undefined" && import.meta.url ? new URL(import.meta.url) : null;
if (
  typeof window !== "undefined" &&
  typeof document !== "undefined" &&
  moduleUrl?.searchParams.has("position")
) {
  const positions: DevToolsPosition[] = [
    "bottom-right",
    "bottom-left",
    "top-right",
    "top-left",
  ];
  const requested = moduleUrl.searchParams.get("position");
  const locale = moduleUrl.searchParams.get("locale");
  initDevTools({
    position: positions.includes(requested as DevToolsPosition)
      ? (requested as DevToolsPosition)
      : "bottom-right",
    locale: locale === "en" || locale === "zh" ? locale : undefined,
  });
}
