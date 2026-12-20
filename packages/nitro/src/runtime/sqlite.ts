/** 让 Core 的文档和调度共享同一个 Bun SQLite 连接。 */
import type { Database, SQLQueryBindings } from "bun:sqlite";
import type { SqlDatabase, SqlStatement } from "@vultro/core";

/** 适配 Core 的异步读取接口，提交时走同步事务，避免其他请求读到中间状态。 */
export function createSqlDatabase(db: Database): SqlDatabase {
  return {
    dialect: "sqlite",
    prepare(sql) {
      const query = db.query(sql);
      const statement = (params: SQLQueryBindings[]): SqlStatement => ({
        bind: (...values) =>
          statement([...params, ...(values as SQLQueryBindings[])]),
        all: async <T>() => query.all(...params) as T[],
        get: async <T>() => query.get(...params) as T | null,
        run: async () => query.run(...params),
      });
      return statement([]);
    },
    async exec(sql) {
      db.run(sql);
    },
    execSync<T>(sql: string, ...params: unknown[]) {
      return db.query(sql).all(...(params as SQLQueryBindings[])) as T[];
    },
    transactionSync(fn) {
      return db.transaction(fn).immediate();
    },
  };
}
