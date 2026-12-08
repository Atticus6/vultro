import { randomUUID } from "node:crypto";
import mysql from "../../docstore-mysql/src/driver.ts";
import type { MysqlClientLike } from "@vultro/core";

/**
 * Real MySQL / TiDB test context.
 *
 * The connection string comes from the environment, **never put it in code or a commit**:
 *
 * ```bash
 * VULTRO_TEST_MYSQL_URL='mysql://...' bun test
 * ```
 *
 * Every test creates its own database and runs `DROP DATABASE ...` afterwards, so the
 * default database in the connection string (TiDB Cloud's `sys`) is never polluted. TiDB
 * Cloud requires TLS, so SSL is always enabled here; for a local MySQL without TLS, use a
 * TLS-capable instance or adjust this helper.
 */
export interface MysqlTestContext {
  /** Minimal client adapted for `MysqlD1Database`. */
  client: MysqlClientLike;
  /** Database name dedicated to this test. */
  database: string;
  /** Drops the database and closes the connections. */
  close(): Promise<void>;
}

/** Creates a MySQL test context with an isolated database. */
export async function createMysqlTestContext(
  connectionString: string,
): Promise<MysqlTestContext> {
  const connection = await mysql.createConnection({
    uri: connectionString,
    ssl: { rejectUnauthorized: false },
  });

  const database = `vultro_test_${randomUUID().replace(/-/g, "")}`;
  await connection.query(`CREATE DATABASE \`${database}\``);
  await connection.query(`USE \`${database}\``);

  const client: MysqlClientLike = {
    async query<T = Record<string, unknown>>(text: string, values?: unknown[]) {
      const [rows] = await connection.query(text, values);
      if (Array.isArray(rows)) {
        return { rows: rows as T[] };
      }
      const header = rows as { affectedRows?: number; insertId?: number };
      return {
        rows: [],
        affectedRows: header.affectedRows,
        insertId: header.insertId,
      };
    },
    async transaction<T>(callback: (client: MysqlClientLike) => Promise<T>) {
      await connection.beginTransaction();
      try {
        const result = await callback(client);
        await connection.commit();
        return result;
      } catch (error) {
        await connection.rollback();
        throw error;
      }
    },
  };

  return {
    client,
    database,
    async close() {
      try {
        await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
      } finally {
        await connection.end();
      }
    },
  };
}
