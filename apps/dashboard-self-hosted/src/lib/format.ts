/**
 * 纯展示用的格式化工具。
 *
 * 这些函数不依赖 React，也不读全局状态，因此可以直接在 `bun:test` 里
 * 测试（见 `test/format.test.ts`）。Dashboard 的表格 / 日志页会大量复用
 * 它们，保持输出稳定比「本地化到极致」更重要：同一个时间戳在所有页面
 * 都显示成同一种格式，排查问题时不会被格式差异干扰。
 */

/** 把字节数格式化成人类可读的大小（1024 进制）。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const exponent = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1,
  );
  const value = bytes / 1024 ** exponent;
  // 小于 10 时保留一位小数，否则取整，避免表格里出现 1023.9 KB 这种噪声。
  const digits = value < 10 && exponent > 0 ? 1 : 0;
  return `${value.toFixed(digits)} ${units[exponent]}`;
}

/**
 * 格式化毫秒时间戳。
 *
 * `_creationTime` 和日志时间都是毫秒，但系统 UDF 里的 `nextTs` 是
 * **纳秒**（Convex 的调度协议），调用方需要自己先除 1e6。这里只负责
 * 毫秒，避免不同单位混在一起。
 */
export function formatTimestamp(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  return new Date(ms).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

/** 相对时间，例如 `3 分钟前`；用于日志 / 调度列表。 */
export function formatRelativeTime(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  const diff = Date.now() - ms;
  const abs = Math.abs(diff);
  const future = diff < 0;
  const units: Array<[number, string]> = [
    [1000, "秒"],
    [60_000, "分钟"],
    [3_600_000, "小时"],
    [86_400_000, "天"],
  ];
  let label = "刚刚";
  for (let i = units.length - 1; i >= 0; i--) {
    const [size, unit] = units[i]!;
    if (abs >= size) {
      label = `${Math.floor(abs / size)} ${unit}`;
      break;
    }
  }
  if (label === "刚刚") return label;
  return future ? `${label}后` : `${label}前`;
}

/** 把 `executionTime`（秒）格式化成毫秒 / 秒。 */
export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) {
    return "—";
  }
  if (seconds < 1) return `${Math.round(seconds * 1000)} ms`;
  return `${seconds.toFixed(2)} s`;
}

/**
 * JSON 序列化，兼容 Convex 传输层里的 BigInt。
 *
 * 系统 UDF 的调度时间使用 `BigInt` 表示纳秒。浏览器端 `JSON.stringify`
 * 遇到 BigInt 会直接抛错，所以统一走这个 replacer；展示时把 BigInt
 * 转成十进制字符串，避免超过 `Number.MAX_SAFE_INTEGER` 后丢精度。
 */
export function stringifyJson(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, item) => (typeof item === "bigint" ? item.toString() : item),
    2,
  );
}

/**
 * 解析用户输入的 JSON 对象。
 *
 * 只接受普通对象：数组 / 标量传给 `addDocument`、函数调用都会在服务端
 * 报出更晦涩的错误，不如在编辑器里直接提示。空输入按 `{}` 处理，方便
 * 新建文档时只改其中几个字段。
 */
export function parseJsonObject(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  if (!trimmed) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new Error(
      `JSON 解析失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error('需要一个 JSON 对象，例如 { "text": "hello" }');
  }
  return parsed as Record<string, unknown>;
}

/** 文档 ID 太长，表格里只显示前后各 6 个字符。 */
export function shortId(id: string): string {
  if (id.length <= 16) return id;
  return `${id.slice(0, 6)}…${id.slice(-6)}`;
}

/** 把任意错误转成可展示的字符串。 */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "data" in error) {
    const data = (error as { data?: { message?: string } }).data;
    if (data?.message) return data.message;
  }
  return String(error);
}

/**
 * 解析新增文档输入。
 *
 * Dashboard 的 Add 面板允许两种写法：
 * - 单个 JSON 对象：`{ "text": "hi" }`
 * - JSON 数组：`[{ "text": "a" }, { "text": "b" }]`
 *
 * 数组里的每一项都必须是对象；空数组视为无效，避免用户误点“创建”后
 * 什么也没发生。
 */
export function parseJsonDocuments(text: string): Record<string, unknown>[] {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("请输入至少一个 JSON 对象");
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new Error(
      `JSON 解析失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const documents = Array.isArray(parsed) ? parsed : [parsed];
  if (documents.length === 0) throw new Error("文档数组不能为空");
  for (const [index, document] of documents.entries()) {
    if (!document || typeof document !== "object" || Array.isArray(document)) {
      throw new Error(`第 ${index + 1} 项不是 JSON 对象`);
    }
  }
  return documents as Record<string, unknown>[];
}
