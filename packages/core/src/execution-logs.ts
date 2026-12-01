/**
 * ============================================================================
 * 执行日志持久化
 * ============================================================================
 *
 * Runtime 原先只在内存里保留最近 500 条执行日志，Durable Object 被驱逐或
 * 重启后，Dashboard 的 Project Usage / Logs 以及 usage limits 的当前用量
 * 都会归零。这里把日志写穿到 deployment 自己的存储：
 *
 * - 默认模式：DO SQLite 同步写入，构造 Runtime 时立即恢复；
 * - D1 直连模式：写入 D1，`loadBackends()` 时异步恢复。
 *
 * 日志表按 namespace 隔离，组件 Runtime 使用组件路径作为 namespace，
 * 避免父子组件互相覆盖。只保留每个 namespace 最近 500 条，和内存上限一致，
 * 防止长期运行把表撑大。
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
    ...(row.args !== null
      ? { args: JSON.parse(row.args) as string[] }
      : {}),
    ...(row.return_bytes !== null
      ? { returnBytes: Number(row.return_bytes) }
      : {}),
    caller: row.caller,
    identityType: row.identity_type,
  };
}

/**
 * 执行日志存储。
 *
 * 对外只暴露 `loadSync` / `load` / `append` / `clear` / `flush`。
 * D1 写入是异步的，`append` 会串行排队；调用方在返回响应前 `flush()`，
 * 保证日志已经落到 D1。
 */
export class ExecutionLogStore {
  private pending: Promise<void> = Promise.resolve();
  private inserts = 0;

  constructor(
    private readonly sql: SqlExecutor,
    private readonly namespace: string,
    private readonly d1?: D1DatabaseLike,
  ) {
    // SQLite 模式必须在 Runtime 构造阶段就建表并恢复，之后同步读取。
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

  /** SQLite 模式的同步恢复；D1 模式返回空数组（由 `load` 异步恢复）。 */
  loadSync(): ExecutionLog[] {
    if (this.d1) return [];
    return this.readRecentSync();
  }

  /** D1 模式的异步恢复；会先确保表和索引存在。 */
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

  /** 记录一条日志；SQLite 同步写入，D1 排队异步写入。 */
  append(log: ExecutionLog): void {
    if (!this.d1) {
      try {
        this.sql.exec(this.insertSql(), ...this.insertParams(log));
        // 每次插入后裁剪，保证 SQLite 文件不会无限增长。
        this.trimSync();
      } catch (error) {
        // 日志持久化失败不能影响业务请求；Worker 日志里保留错误。
        console.error("[vultro] failed to persist execution log:", error);
      }
      return;
    }
    this.pending = this.pending.then(async () => {
      try {
        await this.d1!
          .prepare(this.insertSql())
          .bind(...this.insertParams(log))
          .run();
        this.inserts += 1;
        // 每 25 条裁剪一次，避免每次调用都多一次 D1 写入。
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
    await this.d1!
      .prepare(
        `DELETE FROM ${TABLE}
         WHERE namespace = ? AND id NOT IN (
           SELECT id FROM ${TABLE} WHERE namespace = ?
           ORDER BY id DESC LIMIT ${MAX_ROWS}
         )`,
      )
      .bind(this.namespace, this.namespace)
      .run();
  }

  /** 清空当前 namespace 的持久化日志。 */
  clear(): void {
    if (!this.d1) {
      this.sql.exec(`DELETE FROM ${TABLE} WHERE namespace = ?`, this.namespace);
      return;
    }
    this.pending = this.pending.then(async () => {
      try {
        await this.d1!
          .prepare(`DELETE FROM ${TABLE} WHERE namespace = ?`)
          .bind(this.namespace)
          .run();
      } catch (error) {
        console.error("[vultro] failed to clear execution logs:", error);
      }
    });
  }

  /** 等待 D1 队列完成；SQLite 模式立即返回。 */
  async flush(): Promise<void> {
    await this.pending;
  }
}
