import { randomUUID } from "node:crypto";
import { SQL } from "bun";
import type { PostgresClientLike } from "@vultro/core";

/**
 * Real Postgres (Neon) test context — Bun native SQL edition.
 *
 * Bun 1.4 ships a built-in `SQL` client that supports Postgres / MySQL directly, so the
 * Bun runtime needs no driver dependencies such as `pg` / `mysql2`; core keeps only the
 * `PostgresClientLike` abstraction and each runtime package creates the real connection.
 *
 * Why every test uses its own schema:
 * - `AsyncCachedDocumentStore` uses fixed `_vultro_*` table names, so several tests
 *   sharing one database would see each other's data;
 * - `SET search_path` confines this test's DDL / queries to a dedicated schema, and
 *   `DROP SCHEMA ... CASCADE` at the end never pollutes the remote database's `public`.
 *
 * The connection string comes from the environment, **never put it in code or a commit**:
 *
 * ```bash
 * VULTRO_TEST_POSTGRES_URL='postgresql://...' bun test
 * ```
 */
export interface PostgresTestContext {
  /** Minimal client adapted for `PostgresD1Database`. */
  client: PostgresClientLike;
  /** Schema name dedicated to this test. */
  schema: string;
  /** Drops the schema and closes the connections. */
  close(): Promise<void>;
}

/**
 * Creates a Postgres test context with an isolated schema.
 *
 * The schema is created first, then `reserve()` takes a dedicated connection to run
 * `SET search_path`: Bun's `SQL` uses a pool by default, and a plain `SET` drifts with the
 * connection, so only a reserved connection guarantees that the following DDL / queries
 * stay inside this test's schema.
 */
export async function createPostgresTestContext(
  connectionString: string,
): Promise<PostgresTestContext> {
  const schema = `vultro_test_${randomUUID().replace(/-/g, "")}`;

  const bootstrap = new SQL(connectionString);
  try {
    await bootstrap.unsafe(`CREATE SCHEMA "${schema}"`);
  } finally {
    await bootstrap.close();
  }

  const sql = new SQL(connectionString, { max: 1 });
  const reserved = await sql.reserve();
  await reserved.unsafe(`SET search_path TO "${schema}"`);

  const client: PostgresClientLike = {
    async query<T = Record<string, unknown>>(text: string, values?: unknown[]) {
      const result = await reserved.unsafe<T[]>(text, values as unknown[]);
      return { rows: result as T[], rowCount: result.affectedRows };
    },
  };

  return {
    client,
    schema,
    async close() {
      try {
        const cleanup = new SQL(connectionString);
        try {
          await cleanup.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        } finally {
          await cleanup.close();
        }
      } finally {
        await reserved.release();
        await sql.close();
      }
    },
  };
}
