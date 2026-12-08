import { randomUUID } from "node:crypto";
import { Client } from "../../docstore-postgres/src/driver.ts";
import type { PostgresClientLike } from "@vultro/core";

/**
 * Real Postgres (Neon) test context.
 *
 * Why every test uses its own schema:
 * - `AsyncCachedDocumentStore` uses fixed `_vultro_*` / table names, so several tests
 *   sharing one database would see each other's data;
 * - `SET search_path` confines this test's DDL / queries to a dedicated schema, and
 *   `DROP SCHEMA ... CASCADE` at the end never pollutes Neon's `public`.
 *
 * The connection string comes from the environment, **never put it in code or a commit**:
 *
 * ```bash
 * VULTRO_TEST_POSTGRES_URL='postgresql://...' bun test
 * ```
 *
 * When the environment variable is not set, the caller should skip the tests (see the
 * Node / Bun `postgres.test.ts`).
 */
export interface PostgresTestContext {
  /** Minimal client adapted for `PostgresD1Database`. */
  client: PostgresClientLike;
  /** Schema name dedicated to this test. */
  schema: string;
  /** Drops the schema and closes the connections. */
  close(): Promise<void>;
}

/** Creates a Postgres test context with an isolated schema. */
export async function createPostgresTestContext(
  connectionString: string,
): Promise<PostgresTestContext> {
  const pg = new Client({ connectionString });
  await pg.connect();

  const schema = `vultro_test_${randomUUID().replace(/-/g, "")}`;
  await pg.query(`CREATE SCHEMA "${schema}"`);
  await pg.query(`SET search_path TO "${schema}"`);

  const client: PostgresClientLike = {
    async query<T = Record<string, unknown>>(text: string, values?: unknown[]) {
      const result = await pg.query(text, values);
      return { rows: result.rows as T[], rowCount: result.rowCount };
    },
  };

  return {
    client,
    schema,
    async close() {
      try {
        await pg.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await pg.end();
      }
    },
  };
}
