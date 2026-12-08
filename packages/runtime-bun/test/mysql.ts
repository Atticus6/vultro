import { randomUUID } from "node:crypto";
import { SQL } from "bun";
import type { MysqlClientLike } from "@vultro/core";

/**
 * Real MySQL / TiDB test context — Bun native SQL edition.
 *
 * Bun 1.4's built-in `SQL` client supports MySQL / MariaDB natively and the placeholder is
 * `?`, so the Bun runtime needs no `mysql2` dependency at all; core keeps only the
 * `MysqlClientLike` abstraction and the runtime package creates the connection.
 *
 * Every test creates its own database and runs `DROP DATABASE ...` afterwards, so the
 * fixed table names cannot pollute each other. The connection string comes from the
 * environment, **never put it in code or a commit**:
 *
 * ```bash
 * VULTRO_TEST_MYSQL_URL='mysql://...' bun test
 * ```
 *
 * TiDB Cloud requires TLS, so `tls: "require"` is used everywhere; for a local MySQL
 * without TLS, change the option to `false`.
 */
export interface MysqlTestContext {
  /** Minimal client adapted for `MysqlD1Database`. */
  client: MysqlClientLike;
  /** Database name dedicated to this test. */
  database: string;
  /** Drops the database and closes the connections. */
  close(): Promise<void>;
}

/** Points the connection string at the new test database (keeping user, password, host and params). */
function withDatabase(connectionString: string, database: string): string {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.toString();
}

/** Adapts Bun's native SQL (including transaction contexts) into core's `MysqlClientLike`. */
function adaptSql(sql: SQL): MysqlClientLike {
  return {
    async query<T = Record<string, unknown>>(text: string, values?: unknown[]) {
      const result = await sql.unsafe<T[]>(text, values as unknown[]);
      return {
        rows: result as T[],
        affectedRows: result.affectedRows,
        insertId: Number(result.lastInsertRowid ?? 0),
      };
    },
    async transaction<T>(callback: (client: MysqlClientLike) => Promise<T>) {
      // `sql.begin` hands the transaction connection to the callback as a scoped client;
      // it is wrapped and then passed to core.
      return sql.begin((tx) => callback(adaptSql(tx as SQL)));
    },
  };
}

/** Creates a MySQL test context with an isolated database. */
export async function createMysqlTestContext(
  connectionString: string,
): Promise<MysqlTestContext> {
  const database = `vultro_test_${randomUUID().replace(/-/g, "")}`;

  const bootstrap = new SQL(connectionString, { tls: "require" });
  try {
    await bootstrap.unsafe(`CREATE DATABASE \`${database}\``);
  } finally {
    await bootstrap.close();
  }

  const sql = new SQL(withDatabase(connectionString, database), { tls: "require" });
  return {
    client: adaptSql(sql),
    database,
    async close() {
      try {
        const cleanup = new SQL(connectionString, { tls: "require" });
        try {
          await cleanup.unsafe(`DROP DATABASE IF EXISTS \`${database}\``);
        } finally {
          await cleanup.close();
        }
      } finally {
        await sql.close();
      }
    },
  };
}
