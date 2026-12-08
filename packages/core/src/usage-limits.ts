/**
 * ============================================================================
 * Deployment usage limits
 * ============================================================================
 *
 * The official dashboard's Usage Limits page calls
 * `list/create/update/delete_usage_limit` and `get_current_usage`. The self-hosted
 * version persists limits in the deployment's own storage:
 *
 * - D1 direct mode writes to `_vultro_usage_limits`;
 * - Default mode writes to a table of the same name in DO SQLite;
 * - `get_current_usage` aggregates function calls, compute, database I/O and egress from
 *   Runtime execution logs to show current values in the Dashboard.
 *
 * `disable`-type limits are checked before a mutation / action runs; once the threshold
 * is exceeded, execution is rejected outright, providing real self-hosted usage
 * protection.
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

/** Aggregate current day / month usage from execution logs. */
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
  ) as Record<UsageMetric, { usage: { current_day: number; current_month: number } }>;

  const add = (metric: UsageMetric, value: number, at: number) => {
    if (at >= monthStart) result[metric].usage.current_month += value;
    if (at >= dayStart) result[metric].usage.current_day += value;
  };

  for (const log of logs) {
    if (log.kind === "dashboard") continue;
    add("functionCalls", 1, log.at);
    const gbHours = (log.durationMs / 3_600_000) * 0.128; // 128MB estimate
    if (log.kind === "query" || log.kind === "mutation") {
      add("queryMutationComputeGbHours", gbHours, log.at);
    } else if (log.kind === "action") {
      add("actionComputeConvexGbHours", gbHours, log.at);
    }
    add(
      "databaseIoGb",
      (log.usageStats.databaseReadBytes + log.usageStats.databaseWriteBytes) / 1024 ** 3,
      log.at,
    );
    add("dataEgressGb", log.usageStats.networkEgressBytes / 1024 ** 3, log.at);
    // Number of index field bytes read by full-text search. The current search
    // implementation scans searchField, so it can report actual bytes read rather than a
    // fixed 0.
    add("searchQueryGb", (log.usageStats.textIndexQueryBytes ?? 0) / 1024 ** 3, log.at);
  }
  return result;
}

/** Usage quota store; the D1 and SQLite backends share the same async API. */
export class UsageLimitService {
  private readonly limits = new Map<string, UsageLimit>();
  private pending: Promise<void> = Promise.resolve();

  constructor(
    private readonly sql: SqlExecutor,
    private readonly d1?: D1DatabaseLike,
  ) {
    // SQLite mode can create tables at construction; D1 mode must wait for load() and
    // can't block the constructor.
    if (!d1) this.sql.exec(this.ddl());
  }

  private ddl(): string {
    return `CREATE TABLE IF NOT EXISTS ${TABLE} (
      id TEXT PRIMARY KEY,
      metric TEXT NOT NULL,
      "window" TEXT NOT NULL,
      limit_type TEXT NOT NULL,
      limit_value REAL NOT NULL,
      enabled INTEGER NOT NULL
    )`;
  }

  async load(): Promise<void> {
    await this.initialize();
    const rows = this.d1
      ? ((
          await this.d1
            .prepare(`SELECT * FROM ${TABLE} ORDER BY metric, "window", limit_type`)
            .all<UsageLimitRow>()
        ).results ?? [])
      : this.sql.exec<UsageLimitRow>(
          `SELECT * FROM ${TABLE} ORDER BY metric, "window", limit_type`,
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
        sql: `INSERT INTO ${TABLE} (id, metric, "window", limit_type, limit_value, enabled)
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
              SET metric = ?, "window" = ?, limit_type = ?, limit_value = ?, enabled = ?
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

  /** Returns the first limit that exceeds the disable threshold. */
  checkDisabled(logs: ExecutionLog[], now = Date.now()): UsageLimit | null {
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
