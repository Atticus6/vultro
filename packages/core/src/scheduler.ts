import { convexToJson, jsonToConvex } from "convex/values";
import type { SqlExecutor } from "./sql.ts";

/**
 * 捕获 UUID 生成器。
 *
 * 官方 workflow 执行 handler 时会临时移除 `globalThis.crypto`；如果此时
 * 组件内部调用 scheduler，直接读全局 crypto 会失败。这里在模块加载时
 * 捕获函数引用，保证定时任务 ID 始终可用。
 */
const capturedCrypto: Crypto | undefined = globalThis.crypto;
const randomUUID: () => string =
  typeof capturedCrypto?.randomUUID === "function"
    ? () => capturedCrypto.randomUUID()
    : () => {
        // 兜底：非加密随机 UUID v4，仅用于本地极端环境。
        return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (char) => {
          const value = Math.floor(Math.random() * 16);
          return (char === "x" ? value : (value & 0x3) | 0x8).toString(16);
        });
      };

/**
 * ============================================================================
 * 计划任务（ctx.scheduler）
 * ============================================================================
 *
 * Convex 的 `ctx.scheduler` 让 mutation/action 把未来要执行的函数写进
 * `_scheduled_functions` 表，由后端在指定时间执行。这里用 Durable Object
 * 的 SQLite + alarm 实现同样的语义：
 *
 * - mutation 里调用 `runAfter` / `runAt` 时只记录到事务副作用，提交成功后才
 *   落库；mutation 失败不会留下「幽灵任务」；
 * - action 里调用则立即落库（action 本身没有事务）；
 * - 任务落库后通过 `onSchedule(runAt)` 设置 DO alarm，到点由 `alarm()` 执行；
 * - 同一个任务只会被 claim 一次，避免 alarm 重入导致重复执行；
 * - 失败的任务保留错误信息，dashboard 可以查看和重试。
 *
 * 当前支持 mutation / action；query 不能调度（和 Convex 一致）。cron 任务
 * 由 `crons.ts` 的 `CronService` 维护，与这里共用 `runDueScheduledJobs()`
 * 和平台的 `SchedulerDriver`。
 */

/** 可以调度的函数类型。 */
export type ScheduledJobKind = "mutation" | "action";

/** 任务状态。`error` 保留错误文本，便于 dashboard 排查。 */
export type ScheduledJobState = "pending" | "running" | "success" | "error" | "cancelled";

/** 一条计划任务。 */
export interface ScheduledJob {
  id: string;
  path: string;
  args: Record<string, unknown>;
  kind: ScheduledJobKind;
  /** 计划执行时间（Unix ms）。 */
  runAt: number;
  state: ScheduledJobState;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  error?: string;
  /** 已尝试执行次数（claim 时递增）。 */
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
    // 历史数据损坏时保留空参数，dashboard 仍然能看到任务本身。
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
 * 计划任务存储。
 *
 * 只负责持久化与状态流转；真正执行函数由 Runtime 负责，避免存储层依赖
 * 函数注册表。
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
   * 构造任务对象但不落库。
   *
   * mutation 需要先拿到 id 返回给用户，提交成功后再调用 `insert`。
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

  /** 落库一条任务；重复 id 视为已成功（remote scheduler 重试用）。 */
  insert(job: ScheduledJob): void {
    if (this.get(job.id)) return;
    this.sql.exec(
      `INSERT INTO _vultro_scheduled_jobs
       (id, path, args_json, kind, run_at, state, created_at, attempts, namespace)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      job.id,
      job.path,
      // 用 Convex 的 JSON 编码，支持 bigint（官方 batch-worker 会调度
      // `{ generation: 1n }` 这类参数）。
      JSON.stringify(convexToJson((job.args ?? {}) as never)),
      job.kind,
      job.runAt,
      "pending",
      job.createdAt,
      0,
      this.namespace,
    );
  }

  /** 取消一个仍处于 pending 的任务；返回是否取消成功。 */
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

  /** 删除任务记录（dashboard 清理用）。 */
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

  /** 到点且仍 pending 的任务，按时间升序。 */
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
   * 抢占任务：pending -> running。
   *
   * DO 是单线程的，但任务执行里有 await；用一次条件更新保证同一个任务不会
   * 被并发的 alarm 执行两次。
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

  /** 结束任务：running -> success/error。 */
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

  /** Dashboard 列表。 */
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

  /** 最近一个待执行任务的时间，用于设置 alarm。 */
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
