/** 将 bun:sqlite 连接适配为 Core 共用的 SQLite 接口。 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Database } from "bun:sqlite";
import type { SqlDatabase, SqlStatement } from "@vultro/core";

/** 把 bun:sqlite 适配成 Core 的 SqlDatabase。 */
function createBunSqlDatabase(db: Database): SqlDatabase {
  return {
    dialect: "sqlite",
    prepare(sql): SqlStatement {
      const query = db.query(sql);
      const statement = (params: unknown[]): SqlStatement => ({
        bind: (...values: unknown[]) => statement([...params, ...values]),
        all: async <T = Record<string, unknown>>() =>
          query.all(...(params as never[])) as T[],
        get: async <T = Record<string, unknown>>() =>
          (query.get(...(params as never[])) as T | null) ?? null,
        run: async () => query.run(...(params as never[])),
      });
      return statement([]);
    },
    async exec(sql: string) {
      db.run(sql);
    },
    execSync<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] {
      return db.query(sql).all(...(params as never[])) as T[];
    },
    transactionSync<T>(callback: () => T): T {
      return db.transaction(callback).immediate();
    },
  };
}

/** 打开并配置 SQLite；初始化失败时关闭连接，避免遗留数据库锁。 */
export function openDatabase(dbPath: string): { database: SqlDatabase; close(): void } {
  if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.run("PRAGMA journal_mode = WAL");
    return { database: createBunSqlDatabase(db), close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}
