/**
 * ============================================================================
 * 函数 console 日志捕获
 * ============================================================================
 *
 * Convex 的函数执行会把 `console.log/info/warn/error/debug` 收集到这次调用
 * 的 `logLines` 里，官方 dashboard 的 Logs 页再按 level 展示。Vultro 之前
 * 只记录函数元数据，console 输出直接进入 Worker 日志，dashboard 看不到。
 *
 * 这里用「安装一次 console 代理 + 按执行栈分发」的方式：
 * - 代理仍然调用原始 console，所以本地 dev 日志不会丢失；
 * - 每次函数执行 push 一个 sink，嵌套的 `ctx.runQuery` / `ctx.runMutation`
 *   产生的日志会同时写入外层 sink，便于一次调用看到完整日志；
 * - 执行结束 pop sink，避免泄漏到下一次调用。
 *
 * 选择模块级栈而不是 AsyncLocalStorage，是为了不要求 Worker 开启
 * `nodejs_compat`；Runtime 的 query / mutation 本身由互斥锁串行执行，
 * action 并发时极端情况下日志可能串到另一个 sink，但不会丢日志。
 */

/** 与官方 `system-udfs/convex/_system/frontend/common` 的 StructuredLogLine 对齐。 */
export interface CapturedLogLine {
  /** 每个 console 参数转成的字符串；dashboard 直接按行展示。 */
  messages: string[];
  level: "LOG" | "DEBUG" | "INFO" | "WARN" | "ERROR";
  /** 毫秒时间戳；官方 dashboard 用它排序和显示时间。 */
  timestamp: number;
  isTruncated: boolean;
  /** 日志来自哪个组件 / 函数；由 Runtime 在落库时补充。 */
  componentPath?: string;
  udfPath?: string;
}

/** 单条日志最多保留的字符数，避免一次 console.log 巨大对象撑爆响应。 */
const MAX_MESSAGE_CHARS = 16_000;

/** 当前激活的日志收集器；栈顶是最近一次函数执行。 */
const sinks: CapturedLogLine[][] = [];
let installed = false;
/**
 * 是否把捕获到的日志继续转发到真实 console。
 *
 * 测试默认关闭（日志仍然进入 `logLines`），避免预期失败场景的堆栈刷屏；
 * 本地调试可设置 `VULTRO_TEST_LOGS=1` 重新打开。
 */
let forwardToConsole = true;

/** 控制日志是否继续打印到真实 console（测试用）。 */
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
    // BigInt / 循环引用都能安全回退到 String。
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

/** 只安装一次 console 代理；测试里多次创建 Runtime 也不会重复包装。 */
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
      // 静音只作用于「正在捕获 + 显式关闭转发」；capture 之外的输出永远可见。
      if (sinks.length === 0) {
        // 函数执行之外不做任何静音：测试框架 / 依赖库的诊断必须可见。
        original(...args);
        return;
      }
      // 捕获中：始终写入 sink；是否同时打印到终端由开关决定。
      if (forwardToConsole) original(...args);
      const line = makeLine(level, args);
      // 嵌套调用时写入所有活跃 sink，让外层调用也能看到子调用的日志。
      for (const sink of sinks) sink.push(line);
    };
  }
}

/**
 * 在 console 捕获作用域内执行函数。
 *
 * 返回结构化日志行，Runtime 会把它写进 ExecutionLog，并转换成 Convex
 * 客户端兼容的 `[LEVEL] message` 字符串返回给 HTTP / WebSocket。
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
    // 函数抛错时也要把已经产生的日志带回调用方，方便 dashboard 展示错误上下文。
    if (error && typeof error === "object") {
      (error as { __vultroLogLines?: CapturedLogLine[] }).__vultroLogLines = sink;
    }
    throw error;
  } finally {
    const index = sinks.lastIndexOf(sink);
    if (index >= 0) sinks.splice(index, 1);
  }
}

/** 转成 Convex 客户端当前解析的旧格式：`[LOG] message`。 */
export function formatClientLogLine(line: CapturedLogLine): string {
  return `[${line.level}] ${line.messages.join(" ")}`;
}
