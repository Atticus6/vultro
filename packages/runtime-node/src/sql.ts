import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * `node:sqlite` → `@vultro/runtime-bun` 的 `BunSqlLike` 适配器。
 *
 * 内核的异步存储路径（`AsyncCachedDocumentStore` + `D1AsyncTransaction`）只依赖
 * `unsafe(sql, params)` 这一个方法，所以 Node 运行时可以完全复用 Bun 适配层，
 * 只需要把底层驱动从 `Bun.SQL` 换成 Node 内置的 `node:sqlite`。
 */
export interface NodeSql {
  unsafe(sql: string, params?: unknown[]): Promise<unknown>;
  close(): Promise<void>;
}

/**
 * 打开一个 SQLite 文件并返回最小异步接口。
 *
 * 判断读 / 写语句：`node:sqlite` 的 `StatementSync.columns()` 对 SELECT 返回
 * 列信息，对 INSERT / UPDATE / DDL 返回空数组；读走 `all()`，写走 `run()`。
 */
export function createNodeSql(databasePath: string): NodeSql {
  mkdirSync(dirname(databasePath), { recursive: true });
  const database = new DatabaseSync(databasePath);

  return {
    async unsafe(sql: string, params: unknown[] = []) {
      const statement = database.prepare(sql);
      if (statement.columns().length > 0) {
        return statement.all(...(params as never[]));
      }
      return statement.run(...(params as never[]));
    },
    async close() {
      database.close();
    },
  };
}
