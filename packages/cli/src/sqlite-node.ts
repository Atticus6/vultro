/** 将 node:sqlite 连接适配为 Core 共用的 SQLite 接口。 */
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import type { SqlDatabase, SqlStatement } from "@vultro/core";

/** node:sqlite 的最小结构；部分工作区的 @types/node 尚未声明该模块。 */
interface NodeSqliteStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
}

interface NodeDatabaseSync {
  exec(sql: string): void;
  prepare(sql: string): NodeSqliteStatement;
  close(): void;
}

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
  DatabaseSync: new (path: string) => NodeDatabaseSync;
};

/** Node sqlite 只接受原始 SQL 值，这里把 boolean/undefined 规整一下。 */
function normalizeSqlParam(
  value: unknown,
): null | number | bigint | string | Uint8Array {
  if (value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  return value as null | number | bigint | string | Uint8Array;
}

/** 把 Node 的 DatabaseSync 适配成 Core 的 SqlDatabase。 */
function createNodeSqlDatabase(db: NodeDatabaseSync): SqlDatabase {
  return {
    dialect: "sqlite",
    prepare(sql): SqlStatement {
      const statement = (params: unknown[]): SqlStatement => ({
        bind: (...values: unknown[]) => statement([...params, ...values]),
        all: async <T = Record<string, unknown>>() => {
          const bound = params.map(normalizeSqlParam);
          return db.prepare(sql).all(...bound) as T[];
        },
        get: async <T = Record<string, unknown>>() => {
          const bound = params.map(normalizeSqlParam);
          const row = db.prepare(sql).get(...bound) as T | undefined;
          return row ?? null;
        },
        run: async () => {
          const bound = params.map(normalizeSqlParam);
          return db.prepare(sql).run(...bound);
        },
      });
      return statement([]);
    },
    async exec(sql: string) {
      db.exec(sql);
    },
    execSync<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] {
      const bound = params.map(normalizeSqlParam);
      return db.prepare(sql).all(...bound) as T[];
    },
    transactionSync<T>(callback: () => T): T {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = callback();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // 事务可能已回滚
        }
        throw error;
      }
    },
  };
}

/** 打开并配置 SQLite；初始化失败时关闭连接，避免遗留数据库锁。 */
export function openDatabase(dbPath: string): { database: SqlDatabase; close(): void } {
  if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA journal_mode = WAL");
    return { database: createNodeSqlDatabase(db), close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}
