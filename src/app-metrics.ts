/**
 * ============================================================================
 * /api/app_metrics/* 的时间序列计算（官方 dashboard）
 * ============================================================================
 *
 * 官方 dashboard 的 Home / Health 页会请求 `/api/app_metrics/*`：
 *
 * - 时间戳是 `{ secs_since_epoch, nanos_since_epoch }`，不是毫秒；
 * - 一条时间序列是 `[timestamp, value]`；
 * - `udf_rate` 是**每秒**速率（前端会乘以 bucket 长度还原次数）；
 * - `latency_percentiles` 的单位是**秒**（前端再乘 1000 显示 ms）；
 * - `*_top_k` 返回 `[name, series][]`。
 *
 * 关键约束：`latency_percentiles` 必须至少返回一个分位数的 key。前端直接
 * `map.get([...map.keys()][0]).entries()`，空 Map 会抛 TypeError。没有样本时
 * 用 `null` 填充 bucket，前端会显示为 0。
 */

/** 引擎记录的一次函数执行。 */
export interface MetricsLog {
  path: string;
  kind: "query" | "mutation" | "action";
  /** 执行开始时间（epoch ms）。 */
  at: number;
  durationMs: number;
  status: "success" | "error";
}

/** dashboard 的时间戳结构。 */
export interface DashboardTimestamp {
  secs_since_epoch: number;
  nanos_since_epoch: number;
}

/** 一条时间序列。 */
export type DashboardSeries = Array<[DashboardTimestamp, number | null]>;

/** 解析后的时间窗口。 */
export interface MetricsWindow {
  start: number;
  end: number;
  numBuckets: number;
  bucketMs: number;
}

function toTimestamp(ms: number): DashboardTimestamp {
  const secs = Math.floor(ms / 1000);
  return {
    secs_since_epoch: secs,
    nanos_since_epoch: Math.floor(((ms - secs * 1000) % 1000) * 1_000_000),
  };
}

function readTimestamp(value: unknown): number | null {
  // dashboard 的 `fetchMetrics` 目前直接传毫秒数；官方客户端历史版本传
  // `{ secs_since_epoch, nanos_since_epoch }`。两种都接受。
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (!value || typeof value !== "object") return null;
  const raw = value as {
    secs_since_epoch?: unknown;
    nanos_since_epoch?: unknown;
  };
  if (typeof raw.secs_since_epoch !== "number") return null;
  const nanos =
    typeof raw.nanos_since_epoch === "number" ? raw.nanos_since_epoch : 0;
  return raw.secs_since_epoch * 1000 + nanos / 1_000_000;
}

/** 解析 dashboard 传来的 `window` 参数；非法输入回退到「最近一小时 / 60 桶」。 */
export function parseMetricsWindow(url: URL): MetricsWindow {
  const now = Date.now();
  let start = now - 60 * 60 * 1000;
  let end = now;
  let numBuckets = 60;
  try {
    const raw = JSON.parse(url.searchParams.get("window") ?? "{}") as {
      start?: unknown;
      end?: unknown;
      num_buckets?: unknown;
    };
    const parsedStart = readTimestamp(raw.start);
    const parsedEnd = readTimestamp(raw.end);
    if (parsedStart !== null) start = parsedStart;
    if (parsedEnd !== null) end = parsedEnd;
    if (typeof raw.num_buckets === "number" && raw.num_buckets > 0) {
      numBuckets = Math.min(Math.max(Math.floor(raw.num_buckets), 1), 500);
    }
  } catch {
    // 忽略非法 JSON，使用默认窗口。
  }
  if (!(end > start)) {
    end = now;
    start = now - 60 * 60 * 1000;
  }
  return { start, end, numBuckets, bucketMs: (end - start) / numBuckets };
}

/** 全零序列。 */
export function emptySeries(window: MetricsWindow): DashboardSeries {
  return Array.from({ length: window.numBuckets }, (_, index) => [
    toTimestamp(window.start + window.bucketMs * index),
    0,
  ]);
}

/** 按窗口分桶。 */
function groupByBucket(
  window: MetricsWindow,
  logs: MetricsLog[],
): MetricsLog[][] {
  const buckets: MetricsLog[][] = Array.from(
    { length: window.numBuckets },
    () => [],
  );
  for (const log of logs) {
    if (log.at < window.start || log.at >= window.end) continue;
    const index = Math.floor((log.at - window.start) / window.bucketMs);
    buckets[Math.min(window.numBuckets - 1, Math.max(0, index))]!.push(log);
  }
  return buckets;
}

/** 按函数路径 / 类型过滤日志。 */
export function selectMetricsLogs(
  logs: MetricsLog[],
  filter: {
    path?: string;
    udfType?: "Query" | "Mutation" | "Action" | "HttpAction";
  },
): MetricsLog[] {
  return logs.filter((log) => {
    if (filter.path !== undefined && log.path !== filter.path) return false;
    if (
      filter.udfType !== undefined &&
      udfTypeOf(log.kind) !== filter.udfType
    ) {
      return false;
    }
    return true;
  });
}

/** `kind` → dashboard 的 udfType。 */
export function udfTypeOf(
  kind: MetricsLog["kind"],
): "Query" | "Mutation" | "Action" {
  if (kind === "mutation") return "Mutation";
  if (kind === "action") return "Action";
  return "Query";
}

/** `udf_rate`：每个 bucket 的调用次数 / bucket 秒数。 */
export function udfRate(
  window: MetricsWindow,
  logs: MetricsLog[],
  metric: string,
): DashboardSeries {
  const buckets = groupByBucket(window, logs);
  const bucketSeconds = window.bucketMs / 1000;
  return buckets.map((bucket, index) => {
    const count =
      metric === "errors"
        ? bucket.filter((log) => log.status === "error").length
        : bucket.length;
    return [
      toTimestamp(window.start + window.bucketMs * index),
      count / bucketSeconds,
    ];
  });
}

/** `cache_hit_percentage`：本实现没有查询缓存，恒为 0。 */
export function cacheHitPercentage(
  window: MetricsWindow,
  _logs: MetricsLog[],
): DashboardSeries {
  return emptySeries(window);
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))]!;
}

/** `latency_percentiles`：每 bucket 的 P50/P90/...（单位秒）。 */
export function latencyPercentiles(
  window: MetricsWindow,
  logs: MetricsLog[],
  percentiles: number[],
): Array<[number, DashboardSeries]> {
  const buckets = groupByBucket(window, logs).map((bucket) =>
    bucket.map((log) => log.durationMs).sort((a, b) => a - b),
  );
  return percentiles.map((p) => [
    p,
    buckets.map((sorted, index) => [
      toTimestamp(window.start + window.bucketMs * index),
      sorted.length === 0 ? null : percentile(sorted, p) / 1000,
    ]) as DashboardSeries,
  ]);
}

/** `function_call_count_top_k`：调用次数最多的函数 + `_rest`。 */
export function functionCallCountTopK(
  window: MetricsWindow,
  logs: MetricsLog[],
  k: number,
): Array<[string, DashboardSeries]> {
  const limit = Math.min(Math.max(Math.floor(k), 1), 50);
  const totals = new Map<string, number>();
  for (const log of logs) {
    if (log.at < window.start || log.at >= window.end) continue;
    totals.set(log.path, (totals.get(log.path) ?? 0) + 1);
  }
  const ranked = [...totals.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name]) => name);
  const top = ranked.slice(0, limit);
  const rest = new Set(ranked.slice(limit));
  const seriesFor = (name: string, isRest: boolean): DashboardSeries => {
    const buckets = groupByBucket(
      window,
      logs.filter((log) => (isRest ? rest.has(log.path) : log.path === name)),
    );
    return buckets.map((bucket, index) => [
      toTimestamp(window.start + window.bucketMs * index),
      bucket.length,
    ]);
  };
  const result: Array<[string, DashboardSeries]> = top.map((name) => [
    name,
    seriesFor(name, false),
  ]);
  if (rest.size > 0) result.push(["_rest", seriesFor("", true)]);
  return result;
}

/** `scheduled_job_lag`：本实现没有持久化调度队列，返回全零。 */
export function scheduledJobLag(window: MetricsWindow): DashboardSeries {
  return emptySeries(window);
}

/**
 * `function_concurrency` 的返回形状。
 *
 * dashboard 的 `asFunctionConcurrency` 只认
 * `outstanding_functions:<env>:<Kind>:<running|queued>` 的对象；返回数组会被
 * 当成空数据。没有并发采样时给空对象，页面显示官方的 empty state。
 */
export type FunctionConcurrencySeries = Record<string, DashboardSeries>;

/** `function_concurrency`：单实例串行执行，没有并发采样。 */
export function functionConcurrency(
  _window: MetricsWindow,
): FunctionConcurrencySeries {
  return {};
}

/** 读取 `percentiles` 参数；非法输入回退到 dashboard 默认的 50/90/95/99。 */
export function readPercentiles(raw: string | null): number[] {
  const fallback = [50, 90, 95, 99];
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return fallback;
    const values = parsed
      .map((value) => Number(value))
      .filter((value) => Number.isFinite(value) && value > 0 && value <= 100);
    return values.length > 0 ? values : fallback;
  } catch {
    return fallback;
  }
}
