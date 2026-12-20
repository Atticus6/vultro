/**
 * 字节数格式化。
 *
 * 统一处理 0 / 负数 / 非有限值，并按 1024 进位。默认风格与 Dashboard 表格
 * 一致：
 *
 *   0        -> "0 B"
 *   512      -> "512 B"
 *   1024     -> "1.0 KB"
 *   1536     -> "1.5 KB"
 *   10 MiB   -> "10 MB"
 *
 * 需要保留两位小数或紧凑风格时通过 options 覆盖；DevTools 的 `525B` 用
 * `{ compact: true, precision: 1 }`。
 */

/** 支持的字节单位，从低到高。 */
export type ByteUnit = "B" | "KB" | "MB" | "GB" | "TB";

const UNITS: ByteUnit[] = ["B", "KB", "MB", "GB", "TB"];

/** formatBytes 的选项。 */
export interface FormatBytesOptions {
  /**
   * 小数位数。
   *
   * - `"auto"`（默认）：KB 及以上且数值小于 10 时保留 1 位，否则取整；
   * - 数字：固定小数位；
   * - 字节（B）始终取整。
   */
  precision?: number | "auto";
  /** 数字与单位之间不加空格；默认加空格。 */
  compact?: boolean;
  /** 最大单位；超过时继续用该单位显示（例如始终用 MB）。 */
  maxUnit?: ByteUnit;
}

/**
 * 把字节数格式化成可读文本。
 *
 * @param bytes 字节数；负数 / NaN / Infinity 按 0 处理。
 * @param options 小数位、紧凑风格和最大单位。
 */
export function formatBytes(
  bytes: number,
  options: FormatBytesOptions = {},
): string {
  const value = Number.isFinite(bytes) ? Math.max(0, bytes) : 0;
  const space = options.compact ? "" : " ";
  if (value < 1024) return String(Math.round(value)) + space + "B";

  const maxIndex = Math.max(0, UNITS.indexOf(options.maxUnit ?? "TB"));
  const exponent = Math.min(
    Math.floor(Math.log(value) / Math.log(1024)),
    maxIndex,
  );
  const scaled = value / 1024 ** exponent;
  const requested =
    options.precision === undefined || options.precision === "auto"
      ? scaled < 10 && exponent > 0
        ? 1
        : 0
      : options.precision;
  // B 始终取整；toFixed 还要求 precision 是 0–100 的有限整数。
  const precision =
    exponent === 0
      ? 0
      : Number.isFinite(requested)
        ? Math.min(100, Math.max(0, Math.floor(requested)))
        : 0;
  return scaled.toFixed(precision) + space + UNITS[exponent];
}
