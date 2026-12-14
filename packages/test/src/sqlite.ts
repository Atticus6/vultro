/**
 * ============================================================================
 * bun:sqlite 内存数据库适配
 * ============================================================================
 *
 * `@vultro/core` 只依赖一个极小的异步 SQL 接口（`SqlDatabase`）：生产环境由
 * 平台适配层（Nitro / D1 / Durable Object）注入，测试环境直接用 Bun 内置的
 * `bun:sqlite`，不需要 db0 之类的驱动层。
 *
 * 每个测试 backend 都会新建一个 `:memory:` 连接，测试之间完全隔离。
 */

import { Database } from "bun:sqlite";

import type { SqlDatabase, SqlStatement } from "@vultro/core";

/** bun:sqlite 能接受的参数类型。 */
type SqlBinding = string | number | bigint | boolean | null | Uint8Array;

/**
 * 把 `bun:sqlite` 连接适配成内核的 `SqlDatabase`。
 *
 * - `dialect = "sqlite"` + `capabilities.transactions = true`：让 `commit()`
 *   走 `BEGIN IMMEDIATE` 事务分支，和本地 SQLite 生产环境一致；
 * - `prepare()` 返回的语句支持链式 `bind()`，与内核其它驱动的用法一致；
 * - `dispose()` 关闭连接，`TestBackend.close()` 调用它。
 */
export class BunSqliteDatabase implements SqlDatabase {
  /** 只有一个方言。 */
  readonly dialect = "sqlite";
  /** 支持交互式事务。 */
  readonly capabilities = { transactions: true };

  /** 底层连接；默认 `:memory:`。 */
  private readonly db: Database;

  constructor(db: Database = new Database(":memory:")) {
    this.db = db;
  }

  prepare(sql: string): SqlStatement {
    // bun:sqlite 的语句是同步的，这里包成 Promise 以匹配内核的异步接口；
    // 参数累积在闭包里，支持 `prepare().bind(a).bind(b)`。
    const statement = (params: SqlBinding[]): SqlStatement => ({
      bind: (...values: unknown[]) =>
        statement([...params, ...(values as SqlBinding[])]),
      all: async <T = Record<string, unknown>>() =>
        this.db.query(sql).all(...params) as T[],
      get: async <T = Record<string, unknown>>() =>
        (this.db.query(sql).get(...params) ?? null) as T | null,
      run: async () => this.db.query(sql).run(...params),
    });
    return statement([]);
  }

  async exec(sql: string): Promise<void> {
    // 支持一次执行多条语句（建表、事务控制）。
    this.db.exec(sql);
  }

  /** 关闭连接；重复调用安全（bun:sqlite 的 close 本身幂等）。 */
  async dispose(): Promise<void> {
    this.db.close();
  }
}
