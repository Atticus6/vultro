import { authHeaders, joinUrlPath, type DeploymentTarget } from "./api";

/**
 * Health 页使用的 app metrics 聚合。
 *
 * Vultro 的 `/api/app_metrics/*` 兼容官方 dashboard 的数据形状：
 *
 * - 单序列：`Array<[timestamp, value | null]>`；
 * - 多序列：`Array<[name, Array<[timestamp, value | null]>]>`；
 * - 时间戳是 `{ secs_since_epoch, nanos_since_epoch }`，不是数字。
 *
 * `fetchMetrics` 一次性并发拉取曲线数据，页面只订阅一个 Promise，避免
 * 每个图表各自处理 loading / 错误状态。
 */

export interface DashboardTimestamp {
  secs_since_epoch: number;
  nanos_since_epoch: number;
}

export type MetricPoint = [DashboardTimestamp, number | null];
export type MetricSeries = MetricPoint[];

export interface MetricsBundle {
  /** 调用次数 Top-K：函数名 -> 序列。 */
  callsByFunction: Array<[string, MetricSeries]>;
  /** 调用次数 / 错误数（每秒速率）。 */
  invocations: MetricSeries;
  errors: MetricSeries;
  /** 失败率（百分比）。 */
  failureRate: MetricSeries;
  /** 查询缓存命中率（百分比）。 */
  cacheHitRate: MetricSeries;
  /** P50 / P90 / P99 延迟（秒）。 */
  latency: Array<[number, MetricSeries]>;
  /** 调度任务延迟（当前后端返回全 0）。 */
  scheduledJobLag: MetricSeries;
  /** 按函数类型拆分的运行中数量。 */
  runningFunctions: Array<[string, MetricSeries]>;
  /** 按函数类型拆分的排队数量。 */
  queuedFunctions: Array<[string, MetricSeries]>;
  /** 窗口起点 / 终点（毫秒），用于坐标轴标签。 */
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
    throw new Error(`${path} 返回 HTTP ${response.status}`);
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
 * 把 invocations / errors 两条每秒速率序列合并成失败率百分比。
 *
 * 两个接口的 bucket 边界一致；按索引对齐即可。分母为 0 的桶返回 null，
 * 让图表断开而不是画出虚假的 0%。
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

/** 官方 function_concurrency 是 key -> timeseries 的映射。 */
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

/** 单个函数的 Statistics 图表数据（Functions → Statistics）。 */
export interface FunctionMetrics {
  invocations: MetricSeries;
  errors: MetricSeries;
  latency: Array<[number, MetricSeries]>;
  cacheHitRate: MetricSeries;
  windowStart: number;
  windowEnd: number;
}

/**
 * 拉取单个函数最近 N 分钟的调用 / 错误 / 延迟 / 缓存命中率。
 *
 * `_system/frontend` 之外的 `/api/app_metrics/*` 支持 `path` 与
 * `componentPath` 过滤，因此不需要在浏览器里过滤全量日志；官方
 * dashboard 的 Functions → Statistics 用的就是这套参数。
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

/** 把每秒速率序列换算成每个时间桶的调用次数（默认 1 小时 / 60 桶）。 */
export function rateToCounts(series: MetricSeries, bucketSeconds = 60): MetricSeries {
  return series.map(([timestamp, value]) => [
    timestamp,
    value === null ? null : value * bucketSeconds,
  ]);
}
