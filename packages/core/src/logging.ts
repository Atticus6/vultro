/**
 * ============================================================================
 * Function console log capture
 * ============================================================================
 *
 * Convex function execution collects `console.log/info/warn/error/debug` into the call's
 * `logLines`, and the official dashboard's Logs page displays them by level. Previously,
 * Vultro only recorded function metadata; console output went straight to Worker logs and
 * was invisible in the dashboard.
 *
 * We install the console proxy once and dispatch by execution stack:
 * - The proxy still calls the original console, so local dev logs are not lost;
 * - Each function execution pushes a sink; logs from nested `ctx.runQuery` /
 *   `ctx.runMutation` are also written to the outer sink, so a single call sees the
 *   complete log;
 * - The sink is popped when execution ends to avoid leaking into the next call.
 *
 * A module-level stack is used instead of AsyncLocalStorage so Workers do not need to
 * enable `nodejs_compat`; Runtime query / mutation execution is already serialized by a
 * mutex, and under extreme action concurrency logs may cross into another sink, but none
 * are lost.
 */

/** Matches the official `system-udfs/convex/_system/frontend/common` StructuredLogLine. */
export interface CapturedLogLine {
  /** String form of each console argument; shown line by line in the dashboard. */
  messages: string[];
  level: "LOG" | "DEBUG" | "INFO" | "WARN" | "ERROR";
  /** Millisecond timestamp; the official dashboard uses it to sort and display time. */
  timestamp: number;
  isTruncated: boolean;
  /** Component / function that produced the log; filled in by Runtime when persisting. */
  componentPath?: string;
  udfPath?: string;
}

/** Max characters per log entry, so one huge console.log cannot blow up the response. */
const MAX_MESSAGE_CHARS = 16_000;

/** Active log collectors; the top of the stack is the most recent function execution. */
const sinks: CapturedLogLine[][] = [];
let installed = false;
/**
 * Whether captured logs are also forwarded to the real console.
 *
 * Disabled by default in tests (logs still go to `logLines`) to avoid noisy stacks from
 * expected failures; set `VULTRO_TEST_LOGS=1` to re-enable it for local debugging.
 */
let forwardToConsole = true;

/** Controls whether logs are also printed to the real console (for tests). */
export function setConsoleLogForwarding(enabled: boolean): void {
  forwardToConsole = enabled;
}

function stringifyArg(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack ?? value.message;
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "symbol" || typeof value === "function") return String(value);
  try {
    // BigInt / circular references fall back safely to String.
    return JSON.stringify(value, (_key, nested) =>
      typeof nested === "bigint" ? `${nested}n` : nested,
    );
  } catch {
    return String(value);
  }
}

function makeLine(level: CapturedLogLine["level"], args: unknown[]): CapturedLogLine {
  let truncated = false;
  const messages: string[] = [];
  let total = 0;
  for (const arg of args) {
    let message = stringifyArg(arg);
    if (message.length > MAX_MESSAGE_CHARS) {
      message = message.slice(0, MAX_MESSAGE_CHARS);
      truncated = true;
    }
    total += message.length;
    if (total > MAX_MESSAGE_CHARS) {
      const remaining = Math.max(0, MAX_MESSAGE_CHARS - (total - message.length));
      message = message.slice(0, remaining);
      truncated = true;
    }
    messages.push(message);
    if (truncated) break;
  }
  return { messages, level, timestamp: Date.now(), isTruncated: truncated };
}

/** Installs the console proxy once; extra test Runtimes will not wrap it again. */
function installConsoleCapture(): void {
  if (installed) return;
  installed = true;
  const levels: Array<
    ["log" | "debug" | "info" | "warn" | "error", CapturedLogLine["level"]]
  > = [
    ["log", "LOG"],
    ["debug", "DEBUG"],
    ["info", "INFO"],
    ["warn", "WARN"],
    ["error", "ERROR"],
  ];
  for (const [method, level] of levels) {
    const original = (console[method] as (...args: unknown[]) => void).bind(console);
    (console as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
      // Muting only applies while capturing with forwarding explicitly disabled; output
      // outside capture is always visible.
      if (sinks.length === 0) {
        // No muting outside function execution: diagnostics from test frameworks /
        // dependencies must remain visible.
        original(...args);
        return;
      }
      // Capturing: always write to the sink; whether to also print to the terminal
      // depends on the flag.
      if (forwardToConsole) original(...args);
      const line = makeLine(level, args);
      // Nested calls write to all active sinks so outer calls also see child logs.
      for (const sink of sinks) sink.push(line);
    };
  }
}

/**
 * Runs a function inside a console capture scope.
 *
 * Returns structured log lines; Runtime writes them to ExecutionLog and converts them to
 * Convex client-compatible `[LEVEL] message` strings for HTTP / WebSocket responses.
 */
export async function captureConsole<T>(
  fn: () => T | Promise<T>,
): Promise<{ result: T; logLines: CapturedLogLine[] }> {
  installConsoleCapture();
  const sink: CapturedLogLine[] = [];
  sinks.push(sink);
  try {
    const result = await fn();
    return { result, logLines: sink };
  } catch (error) {
    // Even if the function throws, return logs produced so far so the dashboard can show
    // error context.
    if (error && typeof error === "object") {
      (error as { __vultroLogLines?: CapturedLogLine[] }).__vultroLogLines = sink;
    }
    throw error;
  } finally {
    const index = sinks.lastIndexOf(sink);
    if (index >= 0) sinks.splice(index, 1);
  }
}

/** Converts to the legacy format currently parsed by Convex clients: `[LOG] message`. */
export function formatClientLogLine(line: CapturedLogLine): string {
  return `[${line.level}] ${line.messages.join(" ")}`;
}
