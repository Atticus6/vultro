/**
 * ============================================================================
 * 官方 dashboard 的 app metrics 聚合
 * ============================================================================
 *
 * 官方 dashboard 的 Functions / Health 页会直接请求 deployment 上的
 * `/api/app_metrics/*` 拿指标时间序列。这些数据在 Convex Cloud 上由托管平台
 * 的监控管道产生；Vultro 没有独立的指标库，但执行日志（`ExecutionLog`）
 * 已经记录了每次调用的函数路径、类型、耗时、成功/失败和时间戳，足够在
 * 本地聚合出同样的形状。
 *
 * 为什么必须自己实现而不是一律返回空数组：
 * 前端 `latency_percentiles` 的数据源是
 *
 *   let n = await P(...)                      // n 是 Map
 *   let s = [...n.keys()]
 *   for (let [e, t] of n.get(s[0]).entries()) // ← 没有空 Map 保护
 *
 * 返回 `[]` 会得到空 Map，`s[0]` 是 `undefined`，`n.get(undefined).entries()`
 * 直接抛 `TypeError: Cannot read properties of undefined (reading 'entries')`。
 * 因此该接口**必须**至少返回一个 percentile 键，没有数据时用全空序列填充。
 *
 * 协议约定（来自 dashboard 前端 bundle，务必保持一致）：
 *
 * - 时间戳是 `{ secs_since_epoch, nanos_since_epoch }`，不是毫秒数；
 * - 时间序列是 `[时间戳, 指标值]` 的数组；
 * - `udf_rate` 的指标是**每秒速率**，前端会乘以桶时长（`timeMultiplier`）
 *   还原成该桶的调用次数；
 * - `latency_percentiles` 的指标是**毫秒**，前端直接展示；
 * - `cache_hit_percentage` 的指标是**百分比**（0-100），前端直接展示；
 * - `*_top_k` 返回 `[名字, 时间序列]` 的数组，前端转成 Map。
 */

import type { ExecutionLog } from "./runtime.ts";

/** 执行日志加上组件路径；与 `Runtime.getAllExecutionLogs()` 的返回一致。 */
export type MetricsLog = ExecutionLog & { component?: string };

/** dashboard 使用的时间戳：秒 + 纳秒，避免毫秒浮点在序列化时丢精度。 */
export interface DashboardTimestamp {
  secs_since_epoch: number;
  nanos_since_epoch: number;
}

/** 一条时间序列：`[时间戳, 指标值]`；`null` 表示该桶没有样本。 */
export type DashboardSeries = Array<[DashboardTimestamp, number | null]>;

/** 解析后的查询窗口。 */
export interface MetricsWindow {
  /** 窗口起点（epoch 毫秒）。 */
  start: number;
  /** 窗口终点（epoch 毫秒），左闭右开。 */
  end: number;
  /** 分桶数量。 */
  numBuckets: number;
  /** 每个桶的时长（毫秒）。 */
  bucketMs: number;
}

/** dashboard 支持的 UDF 类型字符串。 */
export type UdfType = "Query" | "Mutation" | "Action" | "HttpAction";

/** 按函数筛选日志的条件。 */
export interface MetricsFilter {
  /** 函数路径，等于 dashboard 的 `udfIdentifier`（例如 `todos:list`）。 */
  path?: string;
  /** 组件路径；缺省表示根组件。 */
  componentPath?: string;
  /** 只保留指定类型的调用。 */
  udfType?: UdfType;
}

/** 把毫秒时间戳转成 dashboard 的 `{ secs, nanos }` 结构。 */
function toTimestamp(ms: number): DashboardTimestamp {
  const secs = Math.floor(ms / 1000);
  return {
    secs_since_epoch: secs,
    // 取非负余数，避免毫秒为负（理论上不会出现）时 nanos 变成负数。
    nanos_since_epoch: Math.floor(((ms - secs * 1000) % 1000) * 1_000_000),
  };
}

/** 从 `window` 参数里读一个 `{ secs_since_epoch, nanos_since_epoch }`。 */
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
 * 解析 `window` 查询参数。
 *
 * dashboard 传入的是
 * `{"start":{"secs_since_epoch":..,"nanos_since_epoch":..},"end":{..},"num_buckets":60}`。
 * 任何字段非法都退回「最近 1 小时 / 60 桶」，保证后续计算不会除零或产生
 * 负长度数组——指标接口宁可返回空图，也不能 500。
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
    // 非法 JSON 直接用默认窗口。
  }
  // 起止时间颠倒或相等时退回默认窗口，否则 bucketMs 会是 0 或负数。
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

/** 生成一条全 0 的时间序列，用于没有样本的指标。 */
export function emptySeries(window: MetricsWindow): DashboardSeries {
  return Array.from({ length: window.numBuckets }, (_, index) => [
    toTimestamp(window.start + window.bucketMs * index),
    0,
  ]);
}

/** 把日志按窗口分桶；窗口外的日志直接丢弃。 */
function groupByBucket(window: MetricsWindow, logs: MetricsLog[]): MetricsLog[][] {
  const buckets: MetricsLog[][] = Array.from({ length: window.numBuckets }, () => []);
  for (const log of logs) {
    if (log.at < window.start || log.at >= window.end) continue;
    const index = Math.floor((log.at - window.start) / window.bucketMs);
    // 浮点误差可能让最后一个样本算出 numBuckets，夹到合法范围。
    buckets[Math.min(window.numBuckets - 1, Math.max(0, index))]!.push(log);
  }
  return buckets;
}

/** 把 `ExecutionLog.kind` 映射成 dashboard 的 `udfType`。 */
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
 * 按函数 / 组件 / 类型筛选日志。
 *
 * `componentPath` 缺省时只匹配根组件的调用：官方 dashboard 的 `componentPath`
 * 为空表示「app 本身」，不能把同名组件函数的调用也算进去。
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
 * `udf_rate`：每个桶内的调用次数换算成每秒速率。
 *
 * 前端拿到后乘以桶时长（`timeMultiplier`）还原成次数，所以这里必须先除。
 * `metric=errors` 只统计失败调用。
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
      // bucketSeconds 恒为正（parseMetricsWindow 保证），不会出现 Infinity。
      count / bucketSeconds,
    ];
  });
}

/**
 * `cache_hit_percentage`：查询缓存命中率。
 *
 * Vultro 目前不做查询结果缓存（`stream_function_logs` 里 `cachedResult`
 * 恒为 false），因此真实命中率就是 0。这里返回全 0 而不是空数组，保持
 * 序列长度与其他图表一致。
 */
export function cacheHitPercentage(
  window: MetricsWindow,
  _logs: MetricsLog[],
): DashboardSeries {
  return emptySeries(window);
}

/** 计算一组耗时（毫秒）的最近秩百分位。 */
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))]!;
}

/**
 * `latency_percentiles`：每个桶的 P50/P90/P95/P99 执行耗时。
 *
 * 单位是**秒**，不是毫秒。dashboard 前端对每个值做
 * `Math.round((t + Number.EPSILON) * 1e5) / 100`，也就是乘以 1000，
 * 图例写的是 “ms p50”。所以接口必须给秒，前端换算后才是毫秒；
 * 若直接给毫秒，图表会显示成 “7K” 而不是 “7 ms”。
 * 这也和 `stream_function_logs` 里 `executionTime: durationMs / 1000`
 * 的官方单位约定一致。
 *
 * **必须**为每个请求的 percentile 都返回一条序列，即使整个窗口没有样本：
 * dashboard 前端用 `n.get([...n.keys()][0]).entries()` 直接解引用，空 Map
 * 会抛 TypeError（见文件头注释）。没有样本的桶返回 `null`，前端会渲染成 0，
 * 这样既不会崩也不会伪造出「0ms」的假数据点。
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
      // 毫秒 → 秒；保留小数，前端再乘回 1000 时不会丢精度。
      sorted.length === 0 ? null : percentile(sorted, p) / 1000,
    ]) as DashboardSeries,
  ]);
}

/**
 * `function_call_count_top_k`：调用次数最多的前 k 个函数，其余归入 `_rest`。
 *
 * 返回 `[函数路径, 每桶调用次数]` 的数组。前端按次数排序展示，并给
 * `_rest` 分配固定颜色。
 */
export function functionCallCountTopK(
  window: MetricsWindow,
  logs: MetricsLog[],
  k: number,
): Array<[string, DashboardSeries]> {
  const limit = Math.min(Math.max(Math.floor(k), 1), 50);
  // 先按函数汇总窗口内的总调用次数，再排序取前 k。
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
  // `_rest` 是前端约定的聚合桶名字；没有溢出时不要返回空序列。
  if (rest.size > 0) result.push(["_rest", seriesFor("", true)]);
  return result;
}
