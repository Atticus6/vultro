/**
 * 最小 SQL 抽象。
 *
 * 核心存储逻辑只依赖这个接口，因此同一份代码可以运行在：
 * - Cloudflare Durable Object SQLite（生产）；
 * - Bun 的 `bun:sqlite`（单元测试）。
 *
 * 这样做避免把 workerd / Cloudflare 绑定类型带进内核，也让事务、索引、
 * 查询构建器能够在毫秒级单元测试里被充分覆盖。
 */

export type SqlValue = string | number | null;

export interface SqlCursor {
  toArray(): Record<string, unknown>[];
}

export interface SqlStorageLike {
  exec(sql: string, ...params: SqlValue[]): SqlCursor;
}

export interface SqlExecutor {
  /** 执行 SQL；SELECT 返回行数组，DDL/DML 返回空数组。 */
  exec<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): T[];
  /**
   * 可选的同步事务包装器。
   *
   * Durable Object 的 `storage.transactionSync` 可以把多条 SQL 包成一个
   * 原子提交；测试环境没有该 API 时，DocumentStore 会退化为标准
   * `BEGIN IMMEDIATE / COMMIT / ROLLBACK`。
   */
  transactionSync?<T>(fn: () => T): T;
}

/** 把 Durable Object 的 SqlStorage 适配成 SqlExecutor。 */
export function createDurableObjectSqlExecutor(
  sql: SqlStorageLike,
  transactionSync?: <T>(fn: () => T) => T,
): SqlExecutor {
  return {
    exec<T = Record<string, unknown>>(sqlText: string, ...params: SqlValue[]): T[] {
      return sql.exec(sqlText, ...params).toArray() as T[];
    },
    ...(transactionSync ? { transactionSync } : {}),
  };
}

/**
 * 测试适配器：把 `bun:sqlite` 的 Database 包装成 SqlExecutor。
 *
 * 通过语句首单词区分查询和写入：
 * - SELECT / WITH / PRAGMA 使用 `.all()` 取结果；
 * - 其他语句使用 `.run()`。
 *
 * 生产入口不会导入 `bun:sqlite`，因此这个函数只会在测试中使用。
 */
export function createSqlExecutorFromQueryable(queryable: {
  query(sql: string): { all(...params: SqlValue[]): unknown[] };
  run(sql: string, ...params: SqlValue[]): unknown;
}): SqlExecutor {
  return {
    exec<T = Record<string, unknown>>(sqlText: string, ...params: SqlValue[]): T[] {
      const head = sqlText.trimStart().slice(0, 10).toLowerCase();
      if (
        head.startsWith("select") ||
        head.startsWith("with") ||
        head.startsWith("pragma")
      ) {
        return queryable.query(sqlText).all(...params) as T[];
      }
      queryable.run(sqlText, ...params);
      return [];
    },
  };
}
