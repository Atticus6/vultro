/**
 * Minimal SQL abstraction.
 *
 * Core storage logic depends only on this interface, so one codebase can run on:
 * - Cloudflare Durable Object SQLite (production);
 * - Bun's `bun:sqlite` (unit tests).
 *
 * This keeps workerd / Cloudflare binding types out of the kernel, and lets transactions,
 * indexes, and the query builder be thoroughly covered by millisecond-level unit tests.
 */

export type SqlValue = string | number | null;

export interface SqlCursor {
  toArray(): Record<string, unknown>[];
}

export interface SqlStorageLike {
  exec(sql: string, ...params: SqlValue[]): SqlCursor;
}

export interface SqlExecutor {
  /** Executes SQL; SELECT returns an array of rows, while DDL/DML returns an empty array. */
  exec<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): T[];
  /**
   * Optional synchronous transaction wrapper.
   *
   * A Durable Object's `storage.transactionSync` can wrap multiple SQL statements into a
   * single atomic commit; when the test environment lacks this API, DocumentStore falls
   * back to standard `BEGIN IMMEDIATE / COMMIT / ROLLBACK`.
   */
  transactionSync?<T>(fn: () => T): T;
}

/** Adapt a Durable Object's SqlStorage to SqlExecutor. */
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
 * Test adapter: wraps a `bun:sqlite` Database as a SqlExecutor.
 *
 * Queries and writes are told apart by the statement's first word:
 * - SELECT / WITH / PRAGMA fetch results via `.all()`;
 * - everything else goes through `.run()`.
 *
 * The production entry point never imports `bun:sqlite`, so this function is only used in
 * tests.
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
