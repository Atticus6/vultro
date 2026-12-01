/**
 * 展示层格式化工具。
 *
 * 这些函数刻意保持纯函数，方便在 bun:test 里直接断言格式化结果。
 */

/** 把任意 JSON 值格式化成适合放进 `<pre>` 的文本。 */
export function prettyJson(value: unknown): string {
  if (value === undefined) return "undefined";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** 表格单元格展示：字符串原样显示，其它值用压缩 JSON。 */
export function formatCellValue(value: unknown): string {
  if (value === undefined) return "";
  if (value === null) return "null";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** 执行日志的时间戳格式化（本地时区，精确到秒）。 */
export function formatTimestamp(at: number): string {
  if (!Number.isFinite(at)) return "-";
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "-";
  return date.toLocaleTimeString("zh-CN", {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

/** 耗时展示：小于 1ms 时保留两位小数，避免全部显示成 0ms。 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return "-";
  if (ms < 1) return `${ms.toFixed(2)}ms`;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

/** 错误对象转成可展示的字符串。 */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return prettyJson(error);
}

/** 完整日期时间（dashboard 的文件/任务列表用）。 */
export function formatDateTime(at: number): string {
  if (!Number.isFinite(at)) return "-";
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "-";
  return date.toLocaleString("zh-CN", { hour12: false });
}

/** 文件大小展示：B / KB / MB。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "-";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}
