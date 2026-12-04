import { pgStore } from "@vultro/docstore-postgres";
import "@vultro/docstore-postgres/runtime";
import { describe, expect, test } from "bun:test";
import { newDb } from "pg-mem";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { D1AsyncQueryBuilder, D1AsyncTransaction } from "../src/d1-query.ts";
import {
  createHyperdriveDocumentStore,
  translatePostgresSql,
  type PostgresClientLike,
} from "@vultro/docstore-postgres/hyperdrive";
import { readSchema } from "../src/schema.ts";
import { mutation, query } from "../src/index.ts";
import { Runtime } from "../src/runtime.ts";
import { createSqlExecutorFromQueryable } from "../src/sql.ts";
import { Database } from "bun:sqlite";

const rawSchema = defineSchema({
  docs: defineTable({
    text: v.string(),
    channel: v.string(),
    embedding: v.array(v.number()),
  })
    .searchIndex("search_text", {
      searchField: "text",
      filterFields: ["channel"],
    })
    .vectorIndex("by_embedding", {
      vectorField: "embedding",
      dimensions: 3,
      filterFields: ["channel"],
    }),
});

/** 用 pg-mem 创建一个真实 Postgres SQL 语义的内存 client。 */
async function createClient(): Promise<PostgresClientLike> {
  const db = newDb({ noAstCoverageCheck: true });
  const adapter = db.adapters.createPg();
  const client = new adapter.Client();
  await client.connect();
  return {
    async query<T = Record<string, unknown>>(text: string, values?: unknown[]) {
      const result = await client.query(text, values);
      return { rows: result.rows as T[], rowCount: result.rowCount };
    },
  };
}

async function insertDocs(
  store: ReturnType<typeof createHyperdriveDocumentStore>,
  docs: Array<{ text: string; channel: string; embedding: number[] }>,
): Promise<string[]> {
  const tx = new D1AsyncTransaction(
    store as unknown as ConstructorParameters<typeof D1AsyncTransaction>[0],
    store.nextCommitTs(),
  );
  const ids = docs.map((doc) => tx.insert("docs", doc));
  await tx.commit();
  return ids;
}

describe("Hyperdrive / Postgres 文档存储", () => {
  test("SQL 适配：占位符 / AUTOINCREMENT / INSERT OR REPLACE", () => {
    expect(
      translatePostgresSql("INSERT OR REPLACE INTO t (id, value) VALUES (?, ?)"),
    ).toBe("INSERT INTO t (id, value) VALUES ($1, $2) ON CONFLICT DO NOTHING");
    expect(
      translatePostgresSql(
        "CREATE TABLE h (seq INTEGER PRIMARY KEY AUTOINCREMENT, at REAL)",
      ),
    ).toBe("CREATE TABLE h (seq BIGSERIAL PRIMARY KEY, at DOUBLE PRECISION)");
    expect(translatePostgresSql("SELECT '?' AS q, ? AS value")).toBe(
      "SELECT '?' AS q, $1 AS value",
    );
    expect(translatePostgresSql("PRAGMA table_info(_vultro_crons)")).toBe(
      "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = '_vultro_crons'",
    );
    expect(translatePostgresSql("CREATE TABLE t (at INTEGER NOT NULL)")).toBe(
      "CREATE TABLE t (at BIGINT NOT NULL)",
    );
  });

  test("写入 / 读取 / search / vector / 重启恢复", async () => {
    const client = await createClient();
    const store = createHyperdriveDocumentStore(readSchema(rawSchema), client);
    await store.load();

    const ids = await insertDocs(store, [
      { text: "hello postgres", channel: "general", embedding: [1, 0, 0] },
      { text: "hello convex", channel: "news", embedding: [0, 1, 0] },
      { text: "other", channel: "general", embedding: [0, 0, 1] },
    ]);
    await store.flush();

    const table = store.getTable("docs");
    expect(await store.scanAsync(table)).toHaveLength(3);
    for (const id of ids) {
      expect(await store.getAsync(table, id)).not.toBeNull();
    }

    const read = new D1AsyncTransaction(
      store as unknown as ConstructorParameters<typeof D1AsyncTransaction>[0],
      store.nextCommitTs(),
      true,
    );
    const search = (await new D1AsyncQueryBuilder(read, "docs")
      .withSearchIndex("search_text", (q) =>
        q.search("text", "hello").eq("channel", "general"),
      )
      .collect()) as unknown as Array<{ text: string }>;
    expect(search).toHaveLength(1);
    expect(search[0]!.text).toBe("hello postgres");

    const index = table.vectorIndexes!.get("by_embedding")!;
    expect(await store.vectorEntries(table, index)).toHaveLength(3);

    const restarted = createHyperdriveDocumentStore(readSchema(rawSchema), client);
    await restarted.load();
    expect(await restarted.scanAsync(restarted.getTable("docs"))).toHaveLength(3);
  });

  test("unique() 空结果返回 null（与 Convex / SQLite 路径一致）", async () => {
    const client = await createClient();
    const store = createHyperdriveDocumentStore(readSchema(rawSchema), client);
    await store.load();
    const read = new D1AsyncTransaction(
      store as unknown as ConstructorParameters<typeof D1AsyncTransaction>[0],
      store.nextCommitTs(),
      true,
    );

    // Convex Auth 等官方组件大量使用 `.unique()` 做“查不到就创建”的判断；
    // 空表必须返回 null，不能抛错。
    const missing = await new D1AsyncQueryBuilder(read, "docs").unique();
    expect(missing).toBeNull();
  });

  test("Runtime 使用 Hyperdrive store 完成 mutation / query / restart", async () => {
    const sqlDb = new Database(":memory:");
    const sql = createSqlExecutorFromQueryable({
      query: (text: string) => sqlDb.query(text),
      run: (text: string, ...params) => sqlDb.run(text, ...(params as never[])),
    });
    const modules = {
      docs: {
        add: mutation({
          args: {
            text: v.string(),
            channel: v.string(),
            embedding: v.array(v.number()),
          },
          handler: async (ctx: any, args: any) => ctx.db.insert("docs", args),
        }),
        list: query({
          args: {},
          handler: async (ctx: any) => ctx.db.query("docs").collect(),
        }),
      },
    };
    const client = await createClient();
    const runtime = new Runtime({
      docStore: pgStore(),
      sql,
      schema: readSchema(rawSchema),
      modules,
      postgres: { client },
    });
    await runtime.loadBackends();
    await runtime.runPublicMutation("docs:add", {
      text: "hello hyperdrive",
      channel: "general",
      embedding: [1, 0, 0],
    });
    const before = (await runtime.runPublicQuery("docs:list", {})).result as unknown[];
    expect(before).toHaveLength(1);

    const restarted = new Runtime({
      docStore: pgStore(),
      sql,
      schema: readSchema(rawSchema),
      modules,
      postgres: { client },
    });
    await restarted.loadBackends();
    const after = (await restarted.runPublicQuery("docs:list", {})).result as unknown[];
    expect(after).toHaveLength(1);
    sqlDb.close();
  });

  test("update / delete / history 持久化", async () => {
    const client = await createClient();
    const store = createHyperdriveDocumentStore(readSchema(rawSchema), client);
    await store.load();
    const [id] = await insertDocs(store, [
      { text: "before", channel: "general", embedding: [1, 0, 0] },
    ]);
    await store.flush();
    const table = store.getTable("docs");

    const update = new D1AsyncTransaction(
      store as unknown as ConstructorParameters<typeof D1AsyncTransaction>[0],
      store.nextCommitTs(),
    );
    await update.patch("docs", id!, { text: "after" });
    await update.commit();
    expect(await store.getAsync(table, id!)).toMatchObject({ text: "after" });

    const remove = new D1AsyncTransaction(
      store as unknown as ConstructorParameters<typeof D1AsyncTransaction>[0],
      store.nextCommitTs(),
    );
    await remove.delete("docs", id!);
    await remove.commit();
    expect(await store.getAsync(table, id!)).toBeNull();
    expect(store.countHistory()).toBeGreaterThan(0);
  });
});
