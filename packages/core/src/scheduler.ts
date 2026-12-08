import { convexToJson, jsonToConvex } from "convex/values";
import type { SqlExecutor } from "./sql.ts";

/**
 * Capture the UUID generator.
 *
 * The official workflow temporarily removes `globalThis.crypto` while executing a
 * handler; if the component calls the scheduler at that time, reading global crypto
 * directly will fail. Capture the function reference at module load so scheduled task IDs
 * remain available.
 */
const capturedCrypto: Crypto | undefined = globalThis.crypto;
const randomUUID: () => string =
  typeof capturedCrypto?.randomUUID === "function"
    ? () => capturedCrypto.randomUUID()
    : () => {
        // Fallback: non-cryptographic random UUID v4, only for extreme local environments.
        return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (char) => {
          const value = Math.floor(Math.random() * 16);
          return (char === "x" ? value : (value & 0x3) | 0x8).toString(16);
        });
      };

/**
 * ============================================================================
 * Scheduled tasks (ctx.scheduler)
 * ============================================================================
 *
 * Convex's `ctx.scheduler` lets mutations/actions write future function executions into
 * the `_scheduled_functions` table, which the backend executes at the specified time.
 * This uses Durable Object SQLite + alarms to implement the same semantics:
 *
 * - Calling `runAfter` / `runAt` in a mutation only records a transaction side effect and
 *   writes to the database after commit; a failed mutation does not leave "ghost tasks";
 * - Calling in an action writes immediately (actions have no transaction);
 * - After a task is persisted, `onSchedule(runAt)` sets a DO alarm, and `alarm()`
 *   executes it when due;
 * - A task is claimed only once, preventing re-entrant alarms from double-executing it;
 * - Failed tasks preserve error details for the dashboard to inspect and retry.
 *
 * Currently supports mutation / action; queries cannot be scheduled (same as Convex).
 * Cron tasks are maintained by `CronService` in `crons.ts` and share
 * `runDueScheduledJobs()` and the platform's `SchedulerDriver` with this code.
 */

/** Function types that can be scheduled. */
export type ScheduledJobKind = "mutation" | "action";

/** Task status. `error` retains the error text for dashboard troubleshooting. */
export type ScheduledJobState = "pending" | "running" | "success" | "error" | "cancelled";

/** A scheduled task. */
export interface ScheduledJob {
  id: string;
  path: string;
  args: Record<string, unknown>;
  kind: ScheduledJobKind;
  /** Scheduled execution time (Unix ms). */
  runAt: number;
  state: ScheduledJobState;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  error?: string;
  /** Number of execution attempts (incremented on claim). */
  attempts: number;
}

export interface ScheduledJobListOptions {
  limit?: number;
  offset?: number;
  state?: ScheduledJobState;
}

export interface ScheduledJobListResult {
  jobs: ScheduledJob[];
  total: number;
  limit: number;
  offset: number;
}

interface ScheduledJobRow {
  id: string;
  path: string;
  args_json: string;
  kind: string;
  run_at: number;
  state: string;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  error: string | null;
  attempts: number;
}

function rowToJob(row: ScheduledJobRow): ScheduledJob {
  let args: Record<string, unknown> = {};
  try {
    const parsed = jsonToConvex(JSON.parse(row.args_json)) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      args = parsed as Record<string, unknown>;
    }
  } catch {
    // Keep empty args when historical data is corrupted so the dashboard can still see
    // the task itself.
  }
  return {
    id: row.id,
    path: row.path,
    args,
    kind: row.kind === "action" ? "action" : "mutation",
    runAt: Number(row.run_at),
    state: normalizeState(row.state),
    createdAt: Number(row.created_at),
    ...(row.started_at !== null ? { startedAt: Number(row.started_at) } : {}),
    ...(row.finished_at !== null ? { finishedAt: Number(row.finished_at) } : {}),
    ...(row.error ? { error: row.error } : {}),
    attempts: Number(row.attempts ?? 0),
  };
}

function normalizeState(value: string): ScheduledJobState {
  return value === "running" ||
    value === "success" ||
    value === "error" ||
    value === "cancelled"
    ? value
    : "pending";
}

/**
 * Scheduled task storage.
 *
 * Only handles persistence and state transitions; Runtime handles actual function
 * execution, avoiding a storage-layer dependency on the function registry.
 */
export class SchedulerService {
  private readonly namespace: string;

  constructor(
    private readonly sql: SqlExecutor,
    namespace = "",
  ) {
    this.namespace = namespace;
    this.initialize();
  }

  private initialize(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS _vultro_scheduled_jobs (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        args_json TEXT NOT NULL,
        kind TEXT NOT NULL,
        run_at REAL NOT NULL,
        state TEXT NOT NULL,
        created_at REAL NOT NULL,
        started_at REAL,
        finished_at REAL,
        error TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        namespace TEXT NOT NULL DEFAULT ''
      )
    `);
    const columns = this.sql.exec<{ name: string }>(
      `PRAGMA table_info(_vultro_scheduled_jobs)`,
    );
    if (!columns.some((column) => column.name === "namespace")) {
      this.sql.exec(
        `ALTER TABLE _vultro_scheduled_jobs
         ADD COLUMN namespace TEXT NOT NULL DEFAULT ''`,
      );
    }
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS _vultro_scheduled_due_ns
      ON _vultro_scheduled_jobs (namespace, state, run_at)
    `);
  }

  /**
   * Construct a task object without persisting it.
   *
   * A mutation needs the ID first to return to the user, then calls `insert` after commit.
   */
  create(
    path: string,
    args: Record<string, unknown>,
    runAt: number,
    kind: ScheduledJobKind,
    id?: string,
  ): ScheduledJob {
    if (!Number.isFinite(runAt)) {
      throw new Error("Scheduled run time must be a finite timestamp");
    }
    return {
      id: id ?? `s_${randomUUID().replaceAll("-", "")}`,
      path,
      args,
      kind,
      runAt,
      state: "pending",
      createdAt: Date.now(),
      attempts: 0,
    };
  }

  /** Persist a task; duplicate IDs count as success (for remote scheduler retries). */
  insert(job: ScheduledJob): void {
    if (this.get(job.id)) return;
    this.sql.exec(
      `INSERT INTO _vultro_scheduled_jobs
       (id, path, args_json, kind, run_at, state, created_at, attempts, namespace)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      job.id,
      job.path,
      // Use Convex JSON encoding to support bigint (the official batch-worker schedules
      // arguments like `{ generation: 1n }`).
      JSON.stringify(convexToJson((job.args ?? {}) as never)),
      job.kind,
      job.runAt,
      "pending",
      job.createdAt,
      0,
      this.namespace,
    );
  }

  /** Cancel a task that is still pending; return whether the cancellation succeeded. */
  cancel(id: string): boolean {
    const job = this.get(id);
    if (!job || job.state !== "pending") return false;
    this.sql.exec(
      `UPDATE _vultro_scheduled_jobs
       SET state = 'cancelled', finished_at = ?
       WHERE id = ? AND state = 'pending' AND namespace = ?`,
      Date.now(),
      id,
      this.namespace,
    );
    return true;
  }

  /** Delete a task record (for dashboard cleanup). */
  remove(id: string): boolean {
    const job = this.get(id);
    if (!job) return false;
    this.sql.exec(
      `DELETE FROM _vultro_scheduled_jobs WHERE id = ? AND namespace = ?`,
      id,
      this.namespace,
    );
    return true;
  }

  get(id: string): ScheduledJob | null {
    const rows = this.sql.exec<ScheduledJobRow>(
      `SELECT * FROM _vultro_scheduled_jobs WHERE id = ? AND namespace = ?`,
      id,
      this.namespace,
    );
    const row = rows[0];
    return row ? rowToJob(row) : null;
  }

  /** Due tasks that are still pending, in ascending time order. */
  listDue(now: number, limit = 10): ScheduledJob[] {
    const rows = this.sql.exec<ScheduledJobRow>(
      `SELECT * FROM _vultro_scheduled_jobs
       WHERE state = 'pending' AND run_at <= ? AND namespace = ?
       ORDER BY run_at, created_at, id
       LIMIT ?`,
      now,
      this.namespace,
      Math.max(1, Math.min(limit, 100)),
    );
    return rows.map(rowToJob);
  }

  /**
   * Claim a task: pending -> running.
   *
   * DOs are single-threaded, but task execution contains awaits; a single conditional
   * update ensures the same task is not executed twice by concurrent alarms.
   */
  claim(id: string, now = Date.now()): boolean {
    const job = this.get(id);
    if (!job || job.state !== "pending") return false;
    this.sql.exec(
      `UPDATE _vultro_scheduled_jobs
       SET state = 'running', started_at = ?, attempts = attempts + 1
       WHERE id = ? AND state = 'pending' AND namespace = ?`,
      now,
      id,
      this.namespace,
    );
    return true;
  }

  /** Finish a task: running -> success/error. */
  finish(id: string, state: "success" | "error", error?: string): void {
    this.sql.exec(
      `UPDATE _vultro_scheduled_jobs
       SET state = ?, finished_at = ?, error = ?
       WHERE id = ? AND namespace = ?`,
      state,
      Date.now(),
      error ?? null,
      id,
      this.namespace,
    );
  }

  /** Dashboard listing. */
  list(options: ScheduledJobListOptions = {}): ScheduledJobListResult {
    const state = options.state;
    const totalRows = state
      ? this.sql.exec<{ total: number }>(
          `SELECT COUNT(*) AS total FROM _vultro_scheduled_jobs
           WHERE state = ? AND namespace = ?`,
          state,
          this.namespace,
        )
      : this.sql.exec<{ total: number }>(
          `SELECT COUNT(*) AS total FROM _vultro_scheduled_jobs WHERE namespace = ?`,
          this.namespace,
        );
    const total = Number(totalRows[0]?.total ?? 0);
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
    const offset = Math.max(0, options.offset ?? 0);
    const rows = state
      ? this.sql.exec<ScheduledJobRow>(
          `SELECT * FROM _vultro_scheduled_jobs
           WHERE state = ? AND namespace = ?
           ORDER BY run_at DESC, created_at DESC
           LIMIT ? OFFSET ?`,
          state,
          this.namespace,
          limit,
          offset,
        )
      : this.sql.exec<ScheduledJobRow>(
          `SELECT * FROM _vultro_scheduled_jobs
           WHERE namespace = ?
           ORDER BY run_at DESC, created_at DESC
           LIMIT ? OFFSET ?`,
          this.namespace,
          limit,
          offset,
        );
    return { jobs: rows.map(rowToJob), total, limit, offset };
  }

  count(): number {
    const rows = this.sql.exec<{ total: number }>(
      `SELECT COUNT(*) AS total FROM _vultro_scheduled_jobs WHERE namespace = ?`,
      this.namespace,
    );
    return Number(rows[0]?.total ?? 0);
  }

  /** Time of the nearest pending task, used to set the alarm. */
  nextPendingAt(): number | null {
    const rows = this.sql.exec<{ run_at: number }>(
      `SELECT run_at FROM _vultro_scheduled_jobs
       WHERE state = 'pending' AND namespace = ?
       ORDER BY run_at LIMIT 1`,
      this.namespace,
    );
    return rows[0] ? Number(rows[0].run_at) : null;
  }
}
