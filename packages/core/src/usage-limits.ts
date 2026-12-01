/**
 * ============================================================================
 * Deployment usage limits
 * ============================================================================
 *
 * 官方 dashboard 的 Usage Limits 页会调用 `list/create/update/delete_usage_limit`
 * 和 `get_current_usage`。自托管版本把限额持久化到 deployment 自己的存储：
 *
 * - D1 直连模式写入 `_vultro_usage_limits`；
 * - 默认模式写入 DO SQLite 的同名表；
 * - `get_current_usage` 从 Runtime 的执行日志汇总函数调用、compute、
 *   database I/O 和 egress，供 Dashboard 展示当前值。
 *
 * `disable` 类型的限额会在 mutation / action 执行前检查；超过阈值时直接
 * 拒绝执行，形成真实的自托管用量保护。
 */

import type { D1DatabaseLike } from "./d1.ts";
import type { SqlExecutor } from "./sql.ts";
import type { ExecutionLog } from "./runtime.ts";

export type UsageMetric =
  | "functionCalls"
  | "queryMutationComputeGbHours"
  | "actionComputeConvexGbHours"
  | "actionComputeNodeJsGbHours"
  | "actionComputeCpuGbHours"
  | "databaseIoGb"
  | "searchQueryGb"
  | "dataEgressGb"
  | "aiGatewayCostDollars";

export type UsageLimitWindow = "day" | "month";
export type UsageLimitType = "warning" | "disable";

export interface UsageLimitConfig {
  metric: UsageMetric;
  window: UsageLimitWindow;
  limitType: UsageLimitType;
  limit: number;
  enabled: boolean;
}

export interface UsageLimit extends UsageLimitConfig {
  id: string;
}

interface UsageLimitRow {
  id: string;
  metric: string;
  window: string;
  limit_type: string;
  limit_value: number;
  enabled: number;
}

const TABLE = "_vultro_usage_limits";

function rowToLimit(row: UsageLimitRow): UsageLimit {
  return {
    id: row.id,
    metric: row.metric as UsageMetric,
    window: row.window === "day" ? "day" : "month",
    limitType: row.limit_type === "disable" ? "disable" : "warning",
    limit: Number(row.limit_value),
    enabled: Boolean(row.enabled),
  };
}

/** 从执行日志汇总当前 day / month 用量。 */
export function currentUsageFromLogs(
  logs: ExecutionLog[],
  now = Date.now(),
): Record<UsageMetric, { usage: { current_day: number; current_month: number } }> {
  const dayStart = Date.UTC(
    new Date(now).getUTCFullYear(),
    new Date(now).getUTCMonth(),
    new Date(now).getUTCDate(),
  );
  const monthStart = Date.UTC(
    new Date(now).getUTCFullYear(),
    new Date(now).getUTCMonth(),
    1,
  );
  const result = Object.fromEntries(
    (
      [
        "functionCalls",
        "queryMutationComputeGbHours",
        "actionComputeConvexGbHours",
        "actionComputeNodeJsGbHours",
        "actionComputeCpuGbHours",
        "databaseIoGb",
        "searchQueryGb",
        "dataEgressGb",
        "aiGatewayCostDollars",
      ] as UsageMetric[]
    ).map((metric) => [metric, { usage: { current_day: 0, current_month: 0 } }]),
  ) as Record<
    UsageMetric,
    { usage: { current_day: number; current_month: number } }
  >;

  const add = (metric: UsageMetric, value: number, at: number) => {
    if (at >= monthStart) result[metric].usage.current_month += value;
    if (at >= dayStart) result[metric].usage.current_day += value;
  };

  for (const log of logs) {
    if (log.kind === "dashboard") continue;
    add("functionCalls", 1, log.at);
    const gbHours = (log.durationMs / 3_600_000) * 0.128; // 128MB 估算
    if (log.kind === "query" || log.kind === "mutation") {
      add("queryMutationComputeGbHours", gbHours, log.at);
    } else if (log.kind === "action") {
      add("actionComputeConvexGbHours", gbHours, log.at);
    }
    add(
      "databaseIoGb",
      (log.usageStats.databaseReadBytes + log.usageStats.databaseWriteBytes) /
        1024 ** 3,
      log.at,
    );
    add("dataEgressGb", log.usageStats.networkEgressBytes / 1024 ** 3, log.at);
    // 全文搜索读取的索引字段字节数。当前搜索实现会扫描 searchField，
    // 因此这里能给出真实读取量，而不是固定 0。
    add(
      "searchQueryGb",
      (log.usageStats.textIndexQueryBytes ?? 0) / 1024 ** 3,
      log.at,
    );
  }
  return result;
}

/** 用量限额存储；D1 / SQLite 两种后端共用同一套异步 API。 */
export class UsageLimitService {
  private readonly limits = new Map<string, UsageLimit>();
  private pending: Promise<void> = Promise.resolve();

  constructor(
    private readonly sql: SqlExecutor,
    private readonly d1?: D1DatabaseLike,
  ) {
    // SQLite 模式构造时即可建表；D1 模式必须等 load()，不能阻塞构造函数。
    if (!d1) this.sql.exec(this.ddl());
  }

  private ddl(): string {
    return `CREATE TABLE IF NOT EXISTS ${TABLE} (
      id TEXT PRIMARY KEY,
      metric TEXT NOT NULL,
      window TEXT NOT NULL,
      limit_type TEXT NOT NULL,
      limit_value REAL NOT NULL,
      enabled INTEGER NOT NULL
    )`;
  }

  async load(): Promise<void> {
    await this.initialize();
    const rows = this.d1
      ? (
          await this.d1
            .prepare(`SELECT * FROM ${TABLE} ORDER BY metric, window, limit_type`)
            .all<UsageLimitRow>()
        ).results ?? []
      : this.sql.exec<UsageLimitRow>(
          `SELECT * FROM ${TABLE} ORDER BY metric, window, limit_type`,
        );
    this.limits.clear();
    for (const row of rows) this.limits.set(row.id, rowToLimit(row));
  }

  private async initialize(): Promise<void> {
    if (this.d1) await this.d1.prepare(this.ddl()).run();
    else this.sql.exec(this.ddl());
  }

  private enqueue(statements: Array<{ sql: string; params: unknown[] }>): void {
    if (this.d1) {
      this.pending = this.pending.then(async () => {
        const prepared = statements.map((statement) =>
          this.d1!.prepare(statement.sql).bind(...statement.params),
        );
        if (this.d1!.batch) await this.d1!.batch(prepared);
        else for (const statement of prepared) await statement.run();
      });
    } else {
      for (const statement of statements) {
        this.sql.exec(statement.sql, ...(statement.params as never[]));
      }
    }
  }

  async flush(): Promise<void> {
    try {
      await this.pending;
    } finally {
      this.pending = Promise.resolve();
    }
  }

  list(): UsageLimit[] {
    return [...this.limits.values()].sort(
      (a, b) =>
        a.metric.localeCompare(b.metric) ||
        a.window.localeCompare(b.window) ||
        a.limitType.localeCompare(b.limitType),
    );
  }

  async create(config: UsageLimitConfig): Promise<UsageLimit> {
    const limit: UsageLimit = { ...config, id: crypto.randomUUID() };
    this.limits.set(limit.id, limit);
    this.enqueue([
      {
        sql: `INSERT INTO ${TABLE} (id, metric, window, limit_type, limit_value, enabled)
              VALUES (?, ?, ?, ?, ?, ?)`,
        params: [
          limit.id,
          limit.metric,
          limit.window,
          limit.limitType,
          limit.limit,
          limit.enabled ? 1 : 0,
        ],
      },
    ]);
    await this.flush();
    return limit;
  }

  async update(id: string, config: UsageLimitConfig): Promise<UsageLimit | null> {
    const existing = this.limits.get(id);
    if (!existing) return null;
    const limit: UsageLimit = { ...existing, ...config, id };
    this.limits.set(id, limit);
    this.enqueue([
      {
        sql: `UPDATE ${TABLE}
              SET metric = ?, window = ?, limit_type = ?, limit_value = ?, enabled = ?
              WHERE id = ?`,
        params: [
          limit.metric,
          limit.window,
          limit.limitType,
          limit.limit,
          limit.enabled ? 1 : 0,
          id,
        ],
      },
    ]);
    await this.flush();
    return limit;
  }

  async remove(id: string): Promise<boolean> {
    if (!this.limits.delete(id)) return false;
    this.enqueue([{ sql: `DELETE FROM ${TABLE} WHERE id = ?`, params: [id] }]);
    await this.flush();
    return true;
  }

  /** 返回第一个超过 disable 阈值的限额。 */
  checkDisabled(
    logs: ExecutionLog[],
    now = Date.now(),
  ): UsageLimit | null {
    const usage = currentUsageFromLogs(logs, now);
    for (const limit of this.limits.values()) {
      if (!limit.enabled || limit.limitType !== "disable") continue;
      const value =
        limit.window === "day"
          ? usage[limit.metric].usage.current_day
          : usage[limit.metric].usage.current_month;
      if (value >= limit.limit) return limit;
    }
    return null;
  }
}
