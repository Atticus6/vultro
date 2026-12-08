/**
 * ============================================================================
 * Execution log persistence
 * ============================================================================
 *
 * Previously, the Runtime kept only the latest 500 execution logs in memory; when a
 * Durable Object was evicted or restarted, the Dashboard's Project Usage / Logs and the
 * current usage for usage limits would all reset to zero. Logs are now written through to
 * the deployment's own storage:
 *
 * - Default mode: synchronous writes to DO SQLite, restored immediately when the Runtime
 *   is constructed;
 * - Direct D1 mode: writes to D1, restored asynchronously in `loadBackends()`.
 *
 * Log tables are isolated by namespace; component Runtimes use the component path as
 * their namespace, preventing parent and child components from overwriting each other.
 * Only the latest 500 entries per namespace are kept, matching the in-memory limit,
 * preventing the table from growing unbounded over long-running deployments.
 */

import type { D1DatabaseLike } from "./d1.ts";
import type { SqlExecutor, SqlValue } from "./sql.ts";
import type { ExecutionLog } from "./runtime.ts";

const TABLE = "_vultro_execution_logs";
const MAX_ROWS = 500;

interface ExecutionLogRow {
  namespace: string;
  id: number;
  at: number;
  path: string;
  kind: string;
  status: string;
  duration_ms: number;
  version: number | null;
  error: string | null;
  caller: string;
  identity_type: string;
  log_lines: string;
  usage_stats: string;
  args: string | null;
  return_bytes: number | null;
}

function rowToLog(row: ExecutionLogRow): ExecutionLog {
  return {
    id: Number(row.id),
    at: Number(row.at),
    path: row.path,
    kind: row.kind as ExecutionLog["kind"],
    status: row.status === "error" ? "error" : "success",
    durationMs: Number(row.duration_ms),
    ...(row.version !== null ? { version: Number(row.version) } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
    logLines: JSON.parse(row.log_lines) as ExecutionLog["logLines"],
    usageStats: JSON.parse(row.usage_stats) as ExecutionLog["usageStats"],
    ...(row.args !== null ? { args: JSON.parse(row.args) as string[] } : {}),
    ...(row.return_bytes !== null ? { returnBytes: Number(row.return_bytes) } : {}),
    caller: row.caller,
    identityType: row.identity_type,
  };
}

/**
 * Execution log storage.
 *
 * Only `loadSync` / `load` / `append` / `clear` / `flush` are exposed. D1 writes are
 * asynchronous, so `append` queues them serially; callers should `flush()` before
 * returning a response to ensure the logs have landed in D1.
 */
export class ExecutionLogStore {
  private pending: Promise<void> = Promise.resolve();
  private inserts = 0;

  constructor(
    private readonly sql: SqlExecutor,
    private readonly namespace: string,
    private readonly d1?: D1DatabaseLike,
  ) {
    // In SQLite mode, tables must be created and restored during Runtime construction,
    // then read synchronously.
    if (!d1) {
      this.sql.exec(this.ddl());
    }
  }

  private ddl(): string {
    return `CREATE TABLE IF NOT EXISTS ${TABLE} (
      namespace TEXT NOT NULL,
      id INTEGER NOT NULL,
      at INTEGER NOT NULL,
      path TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      duration_ms REAL NOT NULL,
      version INTEGER,
      error TEXT,
      caller TEXT NOT NULL,
      identity_type TEXT NOT NULL,
      log_lines TEXT NOT NULL,
      usage_stats TEXT NOT NULL,
      args TEXT,
      return_bytes INTEGER,
      PRIMARY KEY (namespace, id)
    )`;
  }

  private insertSql(): string {
    return `INSERT OR REPLACE INTO ${TABLE}
      (namespace, id, at, path, kind, status, duration_ms, version, error,
       caller, identity_type, log_lines, usage_stats, args, return_bytes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  }

  private insertParams(log: ExecutionLog): SqlValue[] {
    return [
      this.namespace,
      log.id,
      log.at,
      log.path,
      log.kind,
      log.status,
      log.durationMs,
      log.version ?? null,
      log.error ?? null,
      log.caller,
      log.identityType,
      JSON.stringify(log.logLines),
      JSON.stringify(log.usageStats),
      log.args ? JSON.stringify(log.args) : null,
      log.returnBytes ?? null,
    ];
  }

  /** Recovers synchronous state for SQLite mode; D1 mode returns an empty array (restored asynchronously by `load`). */
  loadSync(): ExecutionLog[] {
    if (this.d1) return [];
    return this.readRecentSync();
  }

  /** Async restore for D1 mode; ensures tables and indexes exist first. */
  async load(): Promise<ExecutionLog[]> {
    if (!this.d1) return this.readRecentSync();
    await this.d1.prepare(this.ddl()).run();
    const rows =
      (
        await this.d1
          .prepare(
            `SELECT * FROM ${TABLE} WHERE namespace = ?
             ORDER BY id DESC LIMIT ${MAX_ROWS}`,
          )
          .bind(this.namespace)
          .all<ExecutionLogRow>()
      ).results ?? [];
    return rows.reverse().map(rowToLog);
  }

  private readRecentSync(): ExecutionLog[] {
    return this.sql
      .exec<ExecutionLogRow>(
        `SELECT * FROM ${TABLE} WHERE namespace = ?
         ORDER BY id DESC LIMIT ${MAX_ROWS}`,
        this.namespace,
      )
      .reverse()
      .map(rowToLog);
  }

  /** Logs a message; SQLite writes synchronously, D1 writes asynchronously via a queue. */
  append(log: ExecutionLog): void {
    if (!this.d1) {
      try {
        this.sql.exec(this.insertSql(), ...this.insertParams(log));
        // Prune after each insert so the SQLite file can't grow without bound.
        this.trimSync();
      } catch (error) {
        // Log persistence failures must not affect business requests; keep the error in
        // the Worker logs.
        console.error("[vultro] failed to persist execution log:", error);
      }
      return;
    }
    this.pending = this.pending.then(async () => {
      try {
        await this.d1!.prepare(this.insertSql())
          .bind(...this.insertParams(log))
          .run();
        this.inserts += 1;
        // Trim every 25 entries to avoid an extra D1 write on every call.
        if (this.inserts % 25 === 0) await this.trimD1();
      } catch (error) {
        console.error("[vultro] failed to persist execution log:", error);
      }
    });
  }

  private trimSync(): void {
    this.sql.exec(
      `DELETE FROM ${TABLE}
       WHERE namespace = ? AND id NOT IN (
         SELECT id FROM ${TABLE} WHERE namespace = ?
         ORDER BY id DESC LIMIT ${MAX_ROWS}
       )`,
      this.namespace,
      this.namespace,
    );
  }

  private async trimD1(): Promise<void> {
    await this.d1!.prepare(
      `DELETE FROM ${TABLE}
         WHERE namespace = ? AND id NOT IN (
           SELECT id FROM ${TABLE} WHERE namespace = ?
           ORDER BY id DESC LIMIT ${MAX_ROWS}
         )`,
    )
      .bind(this.namespace, this.namespace)
      .run();
  }

  /** Clear the persisted logs for the current namespace. */
  clear(): void {
    if (!this.d1) {
      this.sql.exec(`DELETE FROM ${TABLE} WHERE namespace = ?`, this.namespace);
      return;
    }
    this.pending = this.pending.then(async () => {
      try {
        await this.d1!.prepare(`DELETE FROM ${TABLE} WHERE namespace = ?`)
          .bind(this.namespace)
          .run();
      } catch (error) {
        console.error("[vultro] failed to clear execution logs:", error);
      }
    });
  }

  /** Waits for the D1 queue to complete; returns immediately in SQLite mode. */
  async flush(): Promise<void> {
    await this.pending;
  }
}
