import { authHeaders, joinUrlPath, type DeploymentTarget } from "./api";

/**
 * App metrics aggregation used by the Health page.
 *
 * Vultro's `/api/app_metrics/*` matches the official dashboard data shapes:
 *
 * - single series: `Array<[timestamp, value | null]>`;
 * - multiple series: `Array<[name, Array<[timestamp, value | null]>]>`;
 * - timestamps are `{ secs_since_epoch, nanos_since_epoch }`, not numbers.
 *
 * `fetchMetrics` loads all curve data concurrently and the page subscribes to a
 * single Promise, so each chart does not handle its own loading / error state.
 */

export interface DashboardTimestamp {
  secs_since_epoch: number;
  nanos_since_epoch: number;
}

export type MetricPoint = [DashboardTimestamp, number | null];
export type MetricSeries = MetricPoint[];

export interface MetricsBundle {
  /** Top-K invocations: function name -> series. */
  callsByFunction: Array<[string, MetricSeries]>;
  /** Invocations / errors (per-second rate). */
  invocations: MetricSeries;
  errors: MetricSeries;
  /** Failure rate (percentage). */
  failureRate: MetricSeries;
  /** Query cache hit rate (percentage). */
  cacheHitRate: MetricSeries;
  /** P50 / P90 / P99 latency (seconds). */
  latency: Array<[number, MetricSeries]>;
  /** Scheduled job latency (the current backend always returns 0). */
  scheduledJobLag: MetricSeries;
  /** Running count split by function type. */
  runningFunctions: Array<[string, MetricSeries]>;
  /** Queued count split by function type. */
  queuedFunctions: Array<[string, MetricSeries]>;
  /** Window start / end (milliseconds) for axis labels. */
  windowStart: number;
  windowEnd: number;
}

export function timestampToMillis(timestamp: DashboardTimestamp): number {
  return (
    Number(timestamp.secs_since_epoch) * 1000 +
    Number(timestamp.nanos_since_epoch) / 1_000_000
  );
}

function metricsUrl(
  target: DeploymentTarget,
  path: string,
  params: Record<string, string>,
): URL {
  const url = new URL(joinUrlPath(target.url, `/api/app_metrics/${path}`));
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  return url;
}

async function fetchSeries(
  target: DeploymentTarget,
  path: string,
  params: Record<string, string>,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await fetch(metricsUrl(target, path, params), {
    headers: authHeaders(target.adminKey),
    signal,
  });
  if (!response.ok) {
    throw new Error(`${path} returned HTTP ${response.status}`);
  }
  return await response.json();
}

function asSeries(value: unknown): MetricSeries {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (point): point is MetricPoint =>
      Array.isArray(point) &&
      point.length >= 2 &&
      point[0] &&
      typeof point[0] === "object",
  );
}

function asNamedSeries(value: unknown): Array<[string, MetricSeries]> {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (entry): entry is [string, unknown] =>
        Array.isArray(entry) && entry.length >= 2 && typeof entry[0] === "string",
    )
    .map(([name, series]) => [name, asSeries(series)]);
}

/**
 * Merge the invocations / errors per-second series into a failure rate percentage.
 *
 * Both endpoints share bucket boundaries, so aligning by index is enough. Buckets
 * with a zero denominator return null so the chart breaks instead of drawing a fake 0%.
 */
function failureRateSeries(
  invocations: MetricSeries,
  errors: MetricSeries,
): MetricSeries {
  const length = Math.min(invocations.length, errors.length);
  const result: MetricSeries = [];
  for (let index = 0; index < length; index++) {
    const invocationPoint = invocations[index]!;
    const errorPoint = errors[index]!;
    const invocationsPerSecond = invocationPoint[1] ?? 0;
    const errorsPerSecond = errorPoint[1] ?? 0;
    const rate =
      invocationsPerSecond > 0 ? (errorsPerSecond / invocationsPerSecond) * 100 : null;
    result.push([invocationPoint[0], rate]);
  }
  return result;
}

/** The official function_concurrency is a key -> timeseries map. */
function asFunctionConcurrency(value: unknown): {
  running: Array<[string, MetricSeries]>;
  queued: Array<[string, MetricSeries]>;
} {
  const running: Array<[string, MetricSeries]> = [];
  const queued: Array<[string, MetricSeries]> = [];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { running, queued };
  }
  const display: Record<string, string> = {
    "isolate:Query": "Queries",
    "isolate:Mutation": "Mutations",
    "isolate:Action": "Actions",
    "node:Action": "Actions (Node)",
    "isolate:HttpAction": "HTTP Actions",
  };
  for (const [key, series] of Object.entries(value as Record<string, unknown>)) {
    const parts = key.split(":");
    if (parts.length !== 4 || parts[0] !== "outstanding_functions") continue;
    const name = display[`${parts[1]}:${parts[2]}`];
    if (!name) continue;
    const parsed = asSeries(series);
    if (parsed.length === 0) continue;
    if (parts[3] === "running") running.push([name, parsed]);
    else if (parts[3] === "queued") queued.push([name, parsed]);
  }
  return { running, queued };
}

export async function fetchMetrics(
  target: DeploymentTarget,
  minutes: number,
): Promise<MetricsBundle> {
  const end = Date.now();
  const start = end - minutes * 60_000;
  const window = JSON.stringify({ start, end, num_buckets: 60 });
  const signal = AbortSignal.timeout(15_000);

  const [
    callsByFunction,
    invocations,
    errors,
    cacheHitRate,
    latency,
    scheduledJobLag,
    functionConcurrency,
  ] = await Promise.all([
    fetchSeries(target, "function_call_count_top_k", { window, k: "6" }, signal),
    fetchSeries(target, "udf_rate", { window, metric: "invocations" }, signal),
    fetchSeries(target, "udf_rate", { window, metric: "errors" }, signal),
    fetchSeries(target, "cache_hit_percentage", { window }, signal),
    fetchSeries(
      target,
      "latency_percentiles",
      { window, percentiles: JSON.stringify([50, 90, 99]) },
      signal,
    ),
    fetchSeries(target, "scheduled_job_lag", { window }, signal),
    fetchSeries(target, "function_concurrency", { window }, signal),
  ]);

  const invocationSeries = asSeries(invocations);
  const errorSeries = asSeries(errors);

  return {
    callsByFunction: asNamedSeries(callsByFunction),
    invocations: invocationSeries,
    errors: errorSeries,
    failureRate: failureRateSeries(invocationSeries, errorSeries),
    cacheHitRate: asSeries(cacheHitRate),
    latency: Array.isArray(latency)
      ? latency.map((entry) =>
          Array.isArray(entry) && entry.length >= 2
            ? ([Number(entry[0]), asSeries(entry[1])] as [number, MetricSeries])
            : ([0, [] as MetricSeries] as [number, MetricSeries]),
        )
      : [],
    scheduledJobLag: asSeries(scheduledJobLag),
    ...(() => {
      const concurrency = asFunctionConcurrency(functionConcurrency);
      return {
        runningFunctions: concurrency.running,
        queuedFunctions: concurrency.queued,
      };
    })(),
    windowStart: start,
    windowEnd: end,
  };
}

/** Statistics chart data for a single function (Functions → Statistics). */
export interface FunctionMetrics {
  invocations: MetricSeries;
  errors: MetricSeries;
  latency: Array<[number, MetricSeries]>;
  cacheHitRate: MetricSeries;
  windowStart: number;
  windowEnd: number;
}

/**
 * Fetch invocations / errors / latency / cache hit rate for one function over the last N minutes.
 *
 * `/api/app_metrics/*` outside `_system/frontend` supports `path` and `componentPath`
 * filters, so there is no need to filter the full log stream in the browser; the
 * official dashboard's Functions → Statistics uses exactly these params.
 */
export async function fetchFunctionMetrics(
  target: DeploymentTarget,
  path: string,
  componentPath: string | null,
  minutes: number,
): Promise<FunctionMetrics> {
  const end = Date.now();
  const start = end - minutes * 60_000;
  const window = JSON.stringify({ start, end, num_buckets: 60 });
  const filter: Record<string, string> = { window, path };
  if (componentPath) filter.componentPath = componentPath;
  const signal = AbortSignal.timeout(15_000);

  const [invocations, errors, latency, cacheHitRate] = await Promise.all([
    fetchSeries(target, "udf_rate", { ...filter, metric: "invocations" }, signal),
    fetchSeries(target, "udf_rate", { ...filter, metric: "errors" }, signal),
    fetchSeries(
      target,
      "latency_percentiles",
      { ...filter, percentiles: JSON.stringify([50, 90, 99]) },
      signal,
    ),
    fetchSeries(target, "cache_hit_percentage", filter, signal),
  ]);

  return {
    invocations: asSeries(invocations),
    errors: asSeries(errors),
    latency: Array.isArray(latency)
      ? latency.map((entry) =>
          Array.isArray(entry) && entry.length >= 2
            ? ([Number(entry[0]), asSeries(entry[1])] as [number, MetricSeries])
            : ([0, [] as MetricSeries] as [number, MetricSeries]),
        )
      : [],
    cacheHitRate: asSeries(cacheHitRate),
    windowStart: start,
    windowEnd: end,
  };
}

/** Convert a per-second series into calls per bucket (default 1 hour / 60 buckets). */
export function rateToCounts(series: MetricSeries, bucketSeconds = 60): MetricSeries {
  return series.map(([timestamp, value]) => [
    timestamp,
    value === null ? null : value * bucketSeconds,
  ]);
}
