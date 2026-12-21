/** 将 Durable Object 的同步 SQLite API 适配为 Core 的异步 SqlDatabase。 */
import type { SqlDatabase, SqlStatement } from "@vultro/core";
import type {
  DoSqlStorageLike,
  DurableObjectStorageLike,
  SqlCursorLike,
} from "./types.ts";

/** 把 workerd 游标转成普通对象数组；兼容 toArray 与可迭代两种实现。 */
function cursorRows(cursor: SqlCursorLike): Record<string, unknown>[] {
  if (typeof cursor.toArray === "function") return cursor.toArray();
  return [...cursor].map((row) => ({ ...row }));
}

/** DO 的 `storage.sql` + `transactionSync` 实现 Core 的 SqlDatabase。 */
export function createDurableObjectSqlDatabase(
  storage: DurableObjectStorageLike,
): SqlDatabase {
  const sql: DoSqlStorageLike = storage.sql;

  return {
    dialect: "sqlite",
    get storageBytes() {
      return sql.databaseSize;
    },
    // 明确标记支持交互事务：store.commit 会使用 execSync + transactionSync。
    capabilities: { transactions: true },
    prepare(query: string): SqlStatement {
      const make = (params: unknown[]): SqlStatement => {
        const statement: SqlStatement = {
          bind: (...values: unknown[]) => make([...params, ...values]),
          all: async <T = Record<string, unknown>>() =>
            cursorRows(sql.exec(query, ...params)) as T[],
          get: async <T = Record<string, unknown>>() =>
            (cursorRows(sql.exec(query, ...params))[0] ?? null) as T | null,
          run: async () => {
            const cursor = sql.exec(query, ...params);
            // 消费游标以确保 DO SQLite 完成执行。
            cursorRows(cursor);
            return { changes: cursor.rowsWritten ?? 0 };
          },
        };
        return statement;
      };
      return make([]);
    },
    async exec(query: string): Promise<void> {
      sql.exec(query);
    },
    execSync<T = Record<string, unknown>>(
      query: string,
      ...params: unknown[]
    ): T[] {
      return cursorRows(sql.exec(query, ...params)) as T[];
    },
    transactionSync<T>(callback: () => T): T {
      return storage.transactionSync(callback);
    },
  };
}
