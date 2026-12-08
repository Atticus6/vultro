import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import type { D1DatabaseLike, D1PreparedStatementLike } from "../src/d1.ts";
import { D1AsyncQueryBuilder, D1AsyncTransaction } from "../src/d1-query.ts";
import { ShardedAsyncDocumentStore } from "../../docstore-d1/src/sharded.ts";
import { readSchema } from "../src/schema.ts";
import { mutation, query } from "../src/index.ts";
import { Runtime } from "../src/runtime.ts";
import { createSqlExecutorFromQueryable } from "../src/sql.ts";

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

function createFakeD1(): { d1: D1DatabaseLike; db: Database } {
  const db = new Database(":memory:");
  const d1: D1DatabaseLike = {
    prepare(sql: string): D1PreparedStatementLike {
      let params: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          params = values;
          return statement;
        },
        async first<T>() {
          return (db.query(sql).get(...(params as never[])) ?? null) as T | null;
        },
        async all<T>() {
          return { results: db.query(sql).all(...(params as never[])) as T[] };
        },
        async run() {
          db.run(sql, ...(params as never[]));
          return { success: true };
        },
      };
      return statement;
    },
  };
  return { d1, db };
}

async function insertDocs(
  store: ShardedAsyncDocumentStore,
  count: number,
): Promise<string[]> {
  const tx = new D1AsyncTransaction(
    store as unknown as ConstructorParameters<typeof D1AsyncTransaction>[0],
    store.nextCommitTs(),
  );
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    ids.push(
      tx.insert("docs", {
        text: i % 2 === 0 ? `hello shard ${i}` : `other shard ${i}`,
        channel: i % 2 === 0 ? "general" : "news",
        embedding: [i % 2 === 0 ? 1 : 0, i % 2 === 0 ? 0 : 1, 0],
      }),
    );
  }
  await tx.commit();
  return ids;
}

describe("ShardedAsyncDocumentStore", () => {
  test("documents are distributed across shards by ID and scan merges every shard", async () => {
    const shards = [createFakeD1(), createFakeD1(), createFakeD1()];
    const store = new ShardedAsyncDocumentStore(
      readSchema(rawSchema),
      shards.map((shard) => shard.d1),
    );
    await store.load();
    const ids = await insertDocs(store, 12);

    const table = store.getTable("docs");
    const all = await store.scanAsync(table);
    expect(all).toHaveLength(12);
    expect(new Set(all.map((doc) => doc._id)).size).toBe(12);

    // At least two shards are used; 12 random ids landing in one shard is negligible
    // in probability.
    const used = shards.filter((_, index) => store.shardSize(index) > 0).length;
    expect(used).toBeGreaterThanOrEqual(2);

    for (const id of ids) {
      expect(await store.getAsync(table, id)).toMatchObject({ _id: id });
    }
    for (const shard of shards) shard.db.close();
  });

  test("rebuilding the store recovers documents from every D1 shard", async () => {
    const shards = [createFakeD1(), createFakeD1()];
    const schema = readSchema(rawSchema);
    const options = shards.map((shard) => shard.d1);
    const first = new ShardedAsyncDocumentStore(schema, options);
    await first.load();
    const ids = await insertDocs(first, 10);
    await first.flush();

    const restarted = new ShardedAsyncDocumentStore(schema, options);
    await restarted.load();
    const table = restarted.getTable("docs");
    const docs = await restarted.scanAsync(table);
    expect(docs).toHaveLength(10);
    for (const id of ids) {
      expect(await restarted.getAsync(table, id)).not.toBeNull();
    }
    for (const shard of shards) shard.db.close();
  });

  test("search / vector queries merge all shards", async () => {
    const shards = [createFakeD1(), createFakeD1(), createFakeD1()];
    const schema = readSchema(rawSchema);
    const store = new ShardedAsyncDocumentStore(
      schema,
      shards.map((shard) => shard.d1),
    );
    await store.load();
    await insertDocs(store, 12);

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
    expect(search).toHaveLength(6);
    expect(search.every((doc) => doc.text.includes("hello"))).toBe(true);

    const table = store.getTable("docs");
    const index = table.vectorIndexes!.get("by_embedding")!;
    const vectors = await store.vectorEntries(table, index);
    expect(vectors).toHaveLength(12);
    for (const shard of shards) shard.db.close();
  });

  test("the Runtime completes mutation / query / restart on the sharded store", async () => {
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
    const shards = [createFakeD1(), createFakeD1(), createFakeD1()];
    const databases = shards.map((shard) => shard.d1);
    const store = new ShardedAsyncDocumentStore(readSchema(rawSchema), databases);
    const runtime = new Runtime({
      sql,
      schema: readSchema(rawSchema),
      modules,
      store: store as never,
      backend: "d1",
      d1: databases[0],
    });
    await runtime.loadBackends();
    for (let i = 0; i < 9; i++) {
      await runtime.runPublicMutation("docs:add", {
        text: `hello ${i}`,
        channel: i % 2 === 0 ? "general" : "news",
        embedding: [i % 2 === 0 ? 1 : 0, i % 2 === 0 ? 0 : 1, 0],
      });
    }
    const list = (await runtime.runPublicQuery("docs:list", {})).result as unknown[];
    expect(list).toHaveLength(9);

    const restartedStore = new ShardedAsyncDocumentStore(
      readSchema(rawSchema),
      databases,
    );
    const restarted = new Runtime({
      sql,
      schema: readSchema(rawSchema),
      modules,
      store: restartedStore as never,
      backend: "d1",
      d1: databases[0],
    });
    await restarted.loadBackends();
    const after = (await restarted.runPublicQuery("docs:list", {})).result as unknown[];
    expect(after).toHaveLength(9);
    sqlDb.close();
    for (const shard of shards) shard.db.close();
  });

  test("update / delete are only routed to the shard that holds the document", async () => {
    const shards = [createFakeD1(), createFakeD1()];
    const store = new ShardedAsyncDocumentStore(
      readSchema(rawSchema),
      shards.map((shard) => shard.d1),
    );
    await store.load();
    const ids = await insertDocs(store, 6);
    const target = ids[0]!;
    const table = store.getTable("docs");

    const write = new D1AsyncTransaction(
      store as unknown as ConstructorParameters<typeof D1AsyncTransaction>[0],
      store.nextCommitTs(),
    );
    await write.patch("docs", target, { text: "updated text" });
    await write.commit();
    expect(await store.getAsync(table, target)).toMatchObject({
      text: "updated text",
    });

    const remove = new D1AsyncTransaction(
      store as unknown as ConstructorParameters<typeof D1AsyncTransaction>[0],
      store.nextCommitTs(),
    );
    await remove.delete("docs", target);
    await remove.commit();
    expect(await store.getAsync(table, target)).toBeNull();
    expect(await store.scanAsync(table)).toHaveLength(5);
    expect(store.countHistory()).toBeGreaterThan(0);
    for (const shard of shards) shard.db.close();
  });
});
