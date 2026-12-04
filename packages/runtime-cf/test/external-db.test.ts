import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { Client } from "pg";
import mysql from "mysql2/promise";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  mutation,
  query,
  type HyperdriveClientLike,
  type MysqlClientLike,
} from "@vultro/core";
import { createRuntime } from "@vultro/runtime-cf";

/**
 * Cloudflare 运行时 + Hyperdrive 外部 SQL 的真实数据库测试。
 *
 * Hyperdrive 同时支持 Postgres 与 MySQL：绑定只提供连接串，Postgres 用 `pg`
 * 建连，MySQL 用 `mysql2` 建连。这里用连接串直接模拟 Hyperdrive binding 的
 * 输出，测试 DO 是否真的把文档写进外部数据库，以及新 DO 冷启动能否恢复。
 *
 * 连接串只从环境变量读取，默认跳过，避免 CI 依赖外部服务：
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

/** 与 backends.test.ts 同款：用 bun:sqlite 模拟 DO storage.sql / 并发阻塞。 */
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

/** Hyperdrive Postgres：隔离 schema，结束后 DROP，不污染目标库的其他表。 */
async function createHyperdrivePgFixture(url: string) {
  const pg = new Client({ connectionString: url });
  await pg.connect();
  const schemaName = `vultro_cf_test_${randomUUID().replace(/-/g, "")}`;
  await pg.query(`CREATE SCHEMA "${schemaName}"`);
  await pg.query(`SET search_path TO "${schemaName}"`);

  const client: HyperdriveClientLike = {
    async query<T = Record<string, unknown>>(text: string, values?: unknown[]) {
      const result = await pg.query(text, values);
      return { rows: result.rows as T[], rowCount: result.rowCount };
    },
  };
  return {
    client,
    async directRows() {
      // D1CachedDocumentStore 把所有表统一写进 _vultro_documents，data 是 JSON。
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

/** Hyperdrive MySQL：隔离 database，结束后 DROP DATABASE。 */
async function createHyperdriveMysqlFixture(url: string) {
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

describe("Cloudflare 运行时 · Hyperdrive 文档存储", () => {
  test.skipIf(!postgresUrl)(
    "Hyperdrive pg（postgres 别名）：写入落库且新 DO 可恢复",
    async () => {
      const fixture = await createHyperdrivePgFixture(postgresUrl!);
      const runtime = createRuntime({
        schema,
        modules,
        docstore: "postgres",
        postgres: { client: fixture.client },
      });
      const state = createFakeDoState();
      const instance = new (runtime.VultroDO as any)(state, {});
      try {
        await state.flush();
        const added = await fetchDo(instance, "mutation", "notes:add", {
          text: "from hyperdrive",
        });
        expect({ status: added.status, body: added.body }).toMatchObject({ status: 200 });
        await state.flush();

        expect(await fixture.directRows()).toEqual(["from hyperdrive"]);

        const listed = await fetchDo(instance, "query", "notes:list", {});
        expect(listed.body.value).toEqual([
          expect.objectContaining({ text: "from hyperdrive" }),
        ]);

        // 全新 DO（空本地 SQLite）应只靠 Hyperdrive/Postgres 恢复同一条文档。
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

  test.skipIf(!postgresUrl)(
    "Hyperdrive pg（原生 hyperdrive 选项）：写入落库",
    async () => {
      const fixture = await createHyperdrivePgFixture(postgresUrl!);
      const runtime = createRuntime({
        schema,
        modules,
        docstore: "hyperdrive",
        hyperdrive: { client: fixture.client },
      });
      const state = createFakeDoState();
      const instance = new (runtime.VultroDO as any)(state, {});
      try {
        await state.flush();
        const added = await fetchDo(instance, "mutation", "notes:add", {
          text: "from hyperdrive option",
        });
        expect({ status: added.status, body: added.body }).toMatchObject({ status: 200 });
        await state.flush();
        expect(await fixture.directRows()).toEqual(["from hyperdrive option"]);
      } finally {
        await state.close();
        await fixture.close();
      }
    },
    120_000,
  );

  test.skipIf(!mysqlUrl)(
    "Hyperdrive mysql：写入落库且新 DO 可恢复",
    async () => {
      const fixture = await createHyperdriveMysqlFixture(mysqlUrl!);
      const runtime = createRuntime({
        schema,
        modules,
        docstore: "mysql",
        mysql: { client: fixture.client },
      });
      const state = createFakeDoState();
      const instance = new (runtime.VultroDO as any)(state, {});
      try {
        await state.flush();
        const added = await fetchDo(instance, "mutation", "notes:add", {
          text: "from hyperdrive mysql",
        });
        expect({ status: added.status, body: added.body }).toMatchObject({ status: 200 });
        await state.flush();

        expect(await fixture.directRows()).toEqual(["from hyperdrive mysql"]);

        const listed = await fetchDo(instance, "query", "notes:list", {});
        expect(listed.body.value).toEqual([
          expect.objectContaining({ text: "from hyperdrive mysql" }),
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
