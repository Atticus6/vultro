import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Adapter from `node:sqlite` to `@vultro/runtime-bun`'s `BunSqlLike`.
 *
 * The kernel's async storage path (`AsyncCachedDocumentStore` + `D1AsyncTransaction`)
 * only depends on the single `unsafe(sql, params)` method, so the Node runtime can reuse
 * the Bun adapter layer entirely and only swap the underlying driver from `Bun.SQL` to
 * Node's built-in `node:sqlite`.
 */
export interface NodeSql {
  unsafe(sql: string, params?: unknown[]): Promise<unknown>;
  close(): Promise<void>;
}

/**
 * Opens a SQLite file and returns the minimal async interface.
 *
 * Reads are told apart from writes as follows: `node:sqlite`'s
 * `StatementSync.columns()` returns column information for SELECT and an empty array for
 * INSERT / UPDATE / DDL, so reads use `all()` and writes use `run()`.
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
