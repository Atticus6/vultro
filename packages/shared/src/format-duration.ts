/**
 * 执行耗时格式化。
 *
 * 运行时会以毫秒或秒返回 duration（DO 指标是秒，AE / Storage stats 是毫秒），
 * 这里统一输出：
 *
 *   0        -> "<1ms"（Workers 时钟只有 1ms 精度）
 *   0.42     -> "0.42ms"
 *   4.7      -> "4.7ms"
 *   174      -> "174ms"
 *   1234     -> "1.23s"
 */

/**
 * 格式化毫秒耗时。
 *
 * @param durationMs 毫秒；null / undefined / NaN 返回 "—"。
 */
export function formatDurationMs(
  durationMs: number | null | undefined,
): string {
  if (
    durationMs === null ||
    durationMs === undefined ||
    !Number.isFinite(durationMs)
  ) {
    return "—";
  }
  if (durationMs === 0) return "<1ms";
  if (durationMs < 1) return `${durationMs.toFixed(2)}ms`;
  if (durationMs < 100) {
    return `${durationMs.toFixed(1).replace(/\.0$/, "")}ms`;
  }
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  return `${(durationMs / 1000).toFixed(2)}s`;
}

/**
 * 格式化秒耗时。
 *
 * 用于 runtime 的 `executionTime`（秒）；内部转成毫秒后复用同一套规则。
 */
export function formatDurationSeconds(
  seconds: number | null | undefined,
): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) {
    return "—";
  }
  return formatDurationMs(seconds * 1000);
}
