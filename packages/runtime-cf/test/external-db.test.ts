import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { Client } from "../../docstore-postgres/src/driver.ts";
import { pgStore } from "../../docstore-postgres/src/index.ts";
import "../../docstore-postgres/src/runtime.ts";
import mysql from "../../docstore-mysql/src/driver.ts";
import { mysqlStore } from "../../docstore-mysql/src/index.ts";
import "../../docstore-mysql/src/runtime.ts";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  mutation,
  query,
  type PostgresClientLike,
  type MysqlClientLike,
} from "@vultro/core";
import { createRuntime } from "@vultro/runtime-cf";

/**
 * Real-database tests for the Cloudflare runtime + Postgres / MySQL external SQL.
 *
 * Postgres connects with `pg` and MySQL with `mysql2`. The connection string is used
 * directly to verify that the DO really writes documents into the external database and
 * that a new DO can restore them on cold start.
 *
 * The connection string is only read from the environment and the tests are skipped by
 * default so CI never depends on external services:
 *
 * ```bash
 * VULTRO_TEST_POSTGRES_URL='postgresql://...' bun test
 * VULTRO_TEST_MYSQL_URL='mysql://...' bun test
 * ```
 */

const schema = defineSchema({
  notes: defineTable({ text: v.string() }),
});

const modules = {
  notes: {
    add: mutation({
      args: { text: v.string() },
      handler: async (ctx: any, args: { text: string }) =>
        ctx.db.insert("notes", { text: args.text }),
    }),
    list: query({
      args: {},
      handler: async (ctx: any) => ctx.db.query("notes").collect(),
    }),
  },
};

/** Same as backends.test.ts: simulates DO storage.sql / concurrency blocking with bun:sqlite. */
function createFakeDoState() {
  const db = new Database(":memory:");
  const pending: Promise<unknown>[] = [];
  return {
    storage: {
      sql: {
        exec(sql: string, ...params: unknown[]) {
          const head = sql.trimStart().slice(0, 16).toLowerCase();
          if (
            head.startsWith("select") ||
            head.startsWith("with") ||
            head.startsWith("pragma")
          ) {
            return { toArray: () => db.query(sql).all(...(params as never[])) };
          }
          db.run(sql, ...(params as never[]));
          return { toArray: () => [] };
        },
      },
      transactionSync<T>(fn: () => T): T {
        return fn();
      },
      async setAlarm() {},
      async getAlarm() {
        return null;
      },
      async deleteAlarm() {},
    },
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    async blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
      const promise = fn();
      pending.push(promise);
      return promise;
    },
    async flush() {
      await Promise.allSettled(pending.splice(0));
    },
    async close() {
      db.close();
    },
  };
}

async function fetchDo(
  instance: any,
  kind: "query" | "mutation",
  path: string,
  args: unknown,
): Promise<{ status: number; body: any }> {
  const response = await instance.fetch(
    new Request(`http://localhost/api/${kind}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path, args }),
    }),
  );
  return { status: response.status, body: await response.json() };
}

/** Postgres: isolated schema, DROPPED afterwards, so other tables in the target database stay untouched. */
async function createPgFixture(url: string) {
  const pg = new Client({ connectionString: url });
  await pg.connect();
  const schemaName = `vultro_cf_test_${randomUUID().replace(/-/g, "")}`;
  await pg.query(`CREATE SCHEMA "${schemaName}"`);
  await pg.query(`SET search_path TO "${schemaName}"`);

  const client: PostgresClientLike = {
    async query<T = Record<string, unknown>>(text: string, values?: unknown[]) {
      const result = await pg.query(text, values);
      return { rows: result.rows as T[], rowCount: result.rowCount };
    },
  };
  return {
    client,
    async directRows() {
      // AsyncCachedDocumentStore writes every table into _vultro_documents, with data as JSON.
      const result = await pg.query<{ data: string }>(
        "SELECT data FROM _vultro_documents",
      );
      return result.rows.map((row) => (JSON.parse(row.data) as { text: string }).text);
    },
    async close() {
      try {
        await pg.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      } finally {
        await pg.end();
      }
    },
  };
}

/** MySQL: isolated database, DROP DATABASE afterwards. */
async function createMysqlFixture(url: string) {
  const connection = await mysql.createConnection({
    uri: url,
    ssl: { rejectUnauthorized: false },
  });
  const database = `vultro_cf_test_${randomUUID().replace(/-/g, "")}`;
  await connection.query(`CREATE DATABASE \`${database}\``);
  await connection.query(`USE \`${database}\``);

  const client: MysqlClientLike = {
    async query<T = Record<string, unknown>>(text: string, values?: unknown[]) {
      const [rows] = await connection.query(text, values);
      if (Array.isArray(rows)) return { rows: rows as T[] };
      const header = rows as { affectedRows?: number; insertId?: number };
      return { rows: [], affectedRows: header.affectedRows, insertId: header.insertId };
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
    async directRows() {
      const [rows] = await connection.query("SELECT data FROM _vultro_documents");
      return (rows as Array<{ data: string }>).map(
        (row) => (JSON.parse(row.data) as { text: string }).text,
      );
    },
    async close() {
      try {
        await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
      } finally {
        await connection.end();
      }
    },
  };
}

const postgresUrl = process.env.VULTRO_TEST_POSTGRES_URL;
const mysqlUrl = process.env.VULTRO_TEST_MYSQL_URL;

describe("Cloudflare runtime: Postgres / MySQL document stores", () => {
  test.skipIf(!postgresUrl)(
    "Postgres: writes are persisted and a new DO can restore them",
    async () => {
      const fixture = await createPgFixture(postgresUrl!);
      const runtime = createRuntime({
        schema,
        modules,
        docstore: "postgres",
        postgres: { client: fixture.client },
        docStore: pgStore(),
      });
      const state = createFakeDoState();
      const instance = new (runtime.VultroDO as any)(state, {});
      try {
        await state.flush();
        const added = await fetchDo(instance, "mutation", "notes:add", {
          text: "from postgres",
        });
        expect({ status: added.status, body: added.body }).toMatchObject({ status: 200 });
        await state.flush();

        expect(await fixture.directRows()).toEqual(["from postgres"]);

        const listed = await fetchDo(instance, "query", "notes:list", {});
        expect(listed.body.value).toEqual([
          expect.objectContaining({ text: "from postgres" }),
        ]);

        // A brand-new DO (empty local SQLite) must restore the same document from Postgres alone.
        const freshState = createFakeDoState();
        const fresh = new (runtime.VultroDO as any)(freshState, {});
        try {
          await freshState.flush();
          const after = await fetchDo(fresh, "query", "notes:list", {});
          expect(after.body.value).toHaveLength(1);
        } finally {
          await freshState.close();
        }
      } finally {
        await state.close();
        await fixture.close();
      }
    },
    120_000,
  );

  test.skipIf(!mysqlUrl)(
    "MySQL: writes are persisted and a new DO can restore them",
    async () => {
      const fixture = await createMysqlFixture(mysqlUrl!);
      const runtime = createRuntime({
        schema,
        modules,
        docstore: "mysql",
        mysql: { client: fixture.client },
        docStore: mysqlStore(),
      });
      const state = createFakeDoState();
      const instance = new (runtime.VultroDO as any)(state, {});
      try {
        await state.flush();
        const added = await fetchDo(instance, "mutation", "notes:add", {
          text: "from postgres mysql",
        });
        expect({ status: added.status, body: added.body }).toMatchObject({ status: 200 });
        await state.flush();

        expect(await fixture.directRows()).toEqual(["from postgres mysql"]);

        const listed = await fetchDo(instance, "query", "notes:list", {});
        expect(listed.body.value).toEqual([
          expect.objectContaining({ text: "from postgres mysql" }),
        ]);

        const freshState = createFakeDoState();
        const fresh = new (runtime.VultroDO as any)(freshState, {});
        try {
          await freshState.flush();
          const after = await fetchDo(fresh, "query", "notes:list", {});
          expect(after.body.value).toHaveLength(1);
        } finally {
          await freshState.close();
        }
      } finally {
        await state.close();
        await fixture.close();
      }
    },
    120_000,
  );
});
