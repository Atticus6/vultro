/**
 * ============================================================================
 * App metrics aggregation for the official dashboard
 * ============================================================================
 *
 * The Functions / Health pages of the official dashboard request
 * `/api/app_metrics/*` on the deployment to fetch metric time series. On Convex
 * Cloud these numbers come from the hosted platform's monitoring pipeline.
 * Vultro has no separate metrics store, but the execution log (`ExecutionLog`)
 * already records the function path, type, duration, success/failure and
 * timestamp of every call, which is enough to aggregate the same shape
 * locally.
 *
 * Why this must be implemented instead of always returning empty arrays:
 * the frontend data source for `latency_percentiles` is
 *
 *   let n = await P(...)                      // n is a Map
 *   let s = [...n.keys()]
 *   for (let [e, t] of n.get(s[0]).entries()) // ← no guard for an empty Map
 *
 * Returning `[]` yields an empty Map, `s[0]` is `undefined`, and
 * `n.get(undefined).entries()` throws
 * `TypeError: Cannot read properties of undefined (reading 'entries')`.
 * The endpoint therefore **must** return at least one percentile key, padded
 * with an empty series when there is no data.
 *
 * Protocol contract (taken from the dashboard frontend bundle; keep in sync):
 *
 * - Timestamps are `{ secs_since_epoch, nanos_since_epoch }`, not milliseconds;
 * - A time series is an array of `[timestamp, metric value]`;
 * - `udf_rate` metrics are **per-second rates**; the frontend multiplies by the
 *   bucket length (`timeMultiplier`) to recover the call count of that bucket;
 * - `latency_percentiles` metrics are in **milliseconds**, displayed directly by
 *   the frontend;
 * - `cache_hit_percentage` metrics are **percentages** (0-100), shown as-is;
 * - `*_top_k` returns an array of `[name, time series]`, which the frontend
 *   turns into a Map.
 */

import type { ExecutionLog } from "./runtime.ts";

/** An execution log with the component path; matches `Runtime.getAllExecutionLogs()`. */
export type MetricsLog = ExecutionLog & { component?: string };

/** Timestamp shape used by the dashboard: seconds + nanos, avoiding float drift in JSON. */
export interface DashboardTimestamp {
  secs_since_epoch: number;
  nanos_since_epoch: number;
}

/** One time series: `[timestamp, metric value]`; `null` means the bucket had no samples. */
export type DashboardSeries = Array<[DashboardTimestamp, number | null]>;

/** A parsed query window. */
export interface MetricsWindow {
  /** Window start (epoch milliseconds). */
  start: number;
  /** Window end (epoch milliseconds), exclusive. */
  end: number;
  /** Number of buckets. */
  numBuckets: number;
  /** Length of each bucket in milliseconds. */
  bucketMs: number;
}

/** UDF type strings understood by the dashboard. */
export type UdfType = "Query" | "Mutation" | "Action" | "HttpAction";

/** Conditions for filtering logs by function. */
export interface MetricsFilter {
  /** Function path, equal to the dashboard's `udfIdentifier` (e.g. `todos:list`). */
  path?: string;
  /** Component path; omitted means the root component. */
  componentPath?: string;
  /** Keep only calls of the given type. */
  udfType?: UdfType;
}

/** Converts a millisecond timestamp into the dashboard's `{ secs, nanos }` shape. */
function toTimestamp(ms: number): DashboardTimestamp {
  const secs = Math.floor(ms / 1000);
  return {
    secs_since_epoch: secs,
    // Take a non-negative remainder so nanos never go negative if ms is
    // negative (which should not happen in practice).
    nanos_since_epoch: Math.floor(((ms - secs * 1000) % 1000) * 1_000_000),
  };
}

/** Reads a `{ secs_since_epoch, nanos_since_epoch }` value from `window`. */
function readTimestamp(value: unknown): number | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as {
    secs_since_epoch?: unknown;
    nanos_since_epoch?: unknown;
  };
  if (typeof raw.secs_since_epoch !== "number") return null;
  const nanos = typeof raw.nanos_since_epoch === "number" ? raw.nanos_since_epoch : 0;
  return raw.secs_since_epoch * 1000 + nanos / 1_000_000;
}

/**
 * Parses the `window` query parameter.
 *
 * The dashboard sends
 * `{"start":{"secs_since_epoch":..,"nanos_since_epoch":..},"end":{..},"num_buckets":60}`.
 * Any invalid field falls back to "last hour / 60 buckets" so later
 * calculations never divide by zero or build negative-length arrays — these
 * metrics endpoints would rather return an empty chart than a 500.
 */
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
    // Invalid JSON falls straight back to the default window.
  }
  // Also fall back when start >= end, otherwise bucketMs would be zero or negative.
  if (!(end > start)) {
    end = now;
    start = now - 60 * 60 * 1000;
  }
  return {
    start,
    end,
    numBuckets,
    bucketMs: (end - start) / numBuckets,
  };
}

/** Builds an all-zero time series, used for metrics without samples. */
export function emptySeries(window: MetricsWindow): DashboardSeries {
  return Array.from({ length: window.numBuckets }, (_, index) => [
    toTimestamp(window.start + window.bucketMs * index),
    0,
  ]);
}

/** Groups logs into window buckets; logs outside the window are dropped. */
function groupByBucket(window: MetricsWindow, logs: MetricsLog[]): MetricsLog[][] {
  const buckets: MetricsLog[][] = Array.from({ length: window.numBuckets }, () => []);
  for (const log of logs) {
    if (log.at < window.start || log.at >= window.end) continue;
    const index = Math.floor((log.at - window.start) / window.bucketMs);
    // Float error can push the last sample to numBuckets; clamp to a valid range.
    buckets[Math.min(window.numBuckets - 1, Math.max(0, index))]!.push(log);
  }
  return buckets;
}

/** Maps `ExecutionLog.kind` to the dashboard's `udfType`. */
function toUdfType(kind: ExecutionLog["kind"]): UdfType {
  switch (kind) {
    case "mutation":
      return "Mutation";
    case "action":
      return "Action";
    default:
      return "Query";
  }
}

/**
 * Filters logs by function / component / type.
 *
 * When `componentPath` is omitted only root-component calls match: for the
 * dashboard an empty `componentPath` means "the app itself", so calls to a
 * component function with the same name must not be included.
 */
export function selectMetricsLogs(
  logs: MetricsLog[],
  filter: MetricsFilter,
): MetricsLog[] {
  return logs.filter((log) => {
    if (filter.path !== undefined && log.path !== filter.path) return false;
    if (filter.udfType !== undefined && toUdfType(log.kind) !== filter.udfType) {
      return false;
    }
    if (filter.componentPath !== undefined) {
      return log.component === filter.componentPath;
    }
    return log.component === undefined;
  });
}

/**
 * `udf_rate`: converts the number of calls per bucket into a per-second rate.
 *
 * The frontend multiplies by the bucket length (`timeMultiplier`) to restore
 * the count, so the division has to happen here. `metric=errors` counts only
 * failed calls.
 */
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
      // bucketSeconds is always positive (guaranteed by parseMetricsWindow), so
      // this never becomes Infinity.
      count / bucketSeconds,
    ];
  });
}

/**
 * `cache_hit_percentage`: query cache hit rate.
 *
 * Vultro does not cache query results yet (`cachedResult` in
 * `stream_function_logs` is always false), so the real hit rate is 0. Return
 * all zeros rather than an empty array so the series length matches the other
 * charts.
 */
export function cacheHitPercentage(
  window: MetricsWindow,
  _logs: MetricsLog[],
): DashboardSeries {
  return emptySeries(window);
}

/** Computes the nearest-rank percentile of a set of durations (milliseconds). */
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))]!;
}

/**
 * `latency_percentiles`: P50/P90/P95/P99 execution duration per bucket.
 *
 * The unit is **seconds**, not milliseconds. The dashboard frontend applies
 * `Math.round((t + Number.EPSILON) * 1e5) / 100` to every value, i.e. multiplies
 * by 1000, and the legend says "ms p50". The endpoint must therefore emit
 * seconds so the conversion yields milliseconds; emitting milliseconds makes
 * the chart show "7K" instead of "7 ms". This also matches the official unit
 * convention of `executionTime: durationMs / 1000` in `stream_function_logs`.
 *
 * Every requested percentile **must** get a series even when the whole window
 * has no samples: the dashboard frontend dereferences
 * `n.get([...n.keys()][0]).entries()` directly, and an empty Map throws a
 * TypeError (see the file header). Buckets without samples return `null`, which
 * the frontend renders as 0 — no crash and no fake "0ms" data points.
 */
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
      // Milliseconds → seconds; keep the fraction so the frontend loses no
      // precision when it multiplies by 1000 again.
      sorted.length === 0 ? null : percentile(sorted, p) / 1000,
    ]) as DashboardSeries,
  ]);
}

/**
 * `function_call_count_top_k`: the top k functions by call count, everything
 * else folded into `_rest`.
 *
 * Returns an array of `[function path, calls per bucket]`. The frontend sorts
 * by count for display and gives `_rest` a fixed color.
 */
export function functionCallCountTopK(
  window: MetricsWindow,
  logs: MetricsLog[],
  k: number,
): Array<[string, DashboardSeries]> {
  const limit = Math.min(Math.max(Math.floor(k), 1), 50);
  // Sum the call counts of the window per function first, then take the top k.
  const totals = new Map<string, number>();
  for (const log of logs) {
    if (log.at < window.start || log.at >= window.end) continue;
    const key = log.component ? `${log.component}:${log.path}` : log.path;
    totals.set(key, (totals.get(key) ?? 0) + 1);
  }
  const ranked = [...totals.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name]) => name);
  const top = ranked.slice(0, limit);
  const rest = new Set(ranked.slice(limit));

  const seriesFor = (name: string, isRest: boolean): DashboardSeries => {
    const buckets = groupByBucket(
      window,
      logs.filter((log) => {
        const key = log.component ? `${log.component}:${log.path}` : log.path;
        return isRest ? rest.has(key) : key === name;
      }),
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
  // `_rest` is the aggregate bucket name expected by the frontend; do not return
  // an empty series when nothing overflowed.
  if (rest.size > 0) result.push(["_rest", seriesFor("", true)]);
  return result;
}
