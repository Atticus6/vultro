import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { mutation, query } from "../src/index.ts";
import type { D1DatabaseLike, D1PreparedStatementLike } from "../src/d1.ts";
import { AsyncCachedDocumentStore } from "../src/index.ts";
import { Runtime } from "../src/runtime.ts";
import { readSchema } from "../src/schema.ts";
import { createTestRuntime } from "./helpers.ts";
import type { VectorizeIndexLike } from "../src/vector.ts";
import { sqliteStore } from "../../docstore-sqlite/src/index.ts";
import "../../docstore-sqlite/src/runtime.ts";

const schema = defineSchema({
  docs: defineTable({
    text: v.string(),
    channel: v.string(),
    embedding: v.array(v.number()),
  }).vectorIndex("by_embedding", {
    vectorField: "embedding",
    dimensions: 3,
    filterFields: ["channel"],
  }),
});

const modules = {
  docs: {
    add: mutation({
      args: {
        text: v.string(),
        channel: v.string(),
        embedding: v.array(v.number()),
      },
      handler: async (
        ctx: any,
        args: { text: string; channel: string; embedding: number[] },
      ) => ctx.db.insert("docs", args),
    }),
    search: query({
      args: {
        vector: v.array(v.number()),
        limit: v.optional(v.number()),
        channel: v.optional(v.string()),
      },
      handler: async (
        ctx: any,
        args: { vector: number[]; limit?: number; channel?: string },
      ) =>
        ctx.vectorSearch("docs", "by_embedding", {
          vector: args.vector,
          limit: args.limit,
          ...(args.channel ? { filter: (q: any) => q.eq("channel", args.channel) } : {}),
        }),
    }),
    remove: mutation({
      args: { id: v.id("docs") },
      handler: async (ctx: any, args: { id: string }) => ctx.db.delete(args.id),
    }),
    searchInMutation: mutation({
      args: { vector: v.array(v.number()) },
      handler: async (ctx: any, args: { vector: number[] }) =>
        ctx.vectorSearch("docs", "by_embedding", {
          vector: args.vector,
          limit: 3,
        }),
    }),
  },
};

function createFakeD1(): D1DatabaseLike {
  const db = new Database(":memory:");
  return {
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
}

async function seed(runtime: Runtime): Promise<void> {
  await runtime.runPublicMutation("docs:add", {
    text: "x axis",
    channel: "general",
    embedding: [1, 0, 0],
  });
  await runtime.runPublicMutation("docs:add", {
    text: "almost x",
    channel: "general",
    embedding: [0.9, 0.1, 0],
  });
  await runtime.runPublicMutation("docs:add", {
    text: "y axis",
    channel: "news",
    embedding: [0, 1, 0],
  });
}

function createFakeVectorize() {
  const upserts: Array<{
    id: string;
    values: number[];
    metadata?: Record<string, unknown>;
    namespace?: string;
  }> = [];
  const deletes: string[] = [];
  const queries: Array<{ vector: number[]; options?: Record<string, unknown> }> = [];
  const fake: VectorizeIndexLike = {
    async upsert(vectors) {
      upserts.push(...vectors);
      return { mutationId: String(upserts.length) };
    },
    async deleteByIds(ids) {
      deletes.push(...ids);
      return { mutationId: String(deletes.length) };
    },
    async query(vector, options) {
      queries.push({ vector, options });
      return {
        matches: [
          { id: "nope:missing", score: 0.5 },
          { id: "other/by_embedding:ignored", score: 0.9 },
        ],
      };
    },
  };
  return { fake, upserts, deletes, queries };
}

describe("Convex 向量索引", () => {
  test("配置 Vectorize 后写入 / 删除 / 查询都走外部索引", async () => {
    const fake = createFakeVectorize();
    const { runtime, db } = createTestRuntime({
      schema,
      modules,
      vectorize: { index: fake.fake, namespace: "test-ns" },
    });
    try {
      await seed(runtime);
      await runtime.flushVectorize();
      expect(fake.upserts).toHaveLength(3);
      expect(fake.upserts[0]!.namespace).toBe("test-ns");
      expect(fake.upserts[0]!.metadata).toMatchObject({
        vultroIndex: "docs/by_embedding",
        channel: "general",
      });

      // fake query 返回的 ID 需要匹配 docs/by_embedding: 前缀才会被接受。
      const query = await runtime.runPublicQuery("docs:search", {
        vector: [1, 0, 0],
        limit: 2,
        channel: "general",
      });
      expect(fake.queries).toHaveLength(1);
      expect(fake.queries[0]!.options).toMatchObject({
        topK: 2,
        namespace: "test-ns",
        filter: {
          channel: { $eq: "general" },
          vultroIndex: { $eq: "docs/by_embedding" },
        },
      });
      expect(query.result).toEqual([]);

      const docs = (
        await runtime.runPublicQuery("docs:search", {
          vector: [1, 0, 0],
          limit: 2,
        })
      ).result;
      expect(Array.isArray(docs)).toBe(true);

      const firstId = fake.upserts[0]!.id.replace("docs/by_embedding:", "");
      await runtime.runPublicMutation("docs:remove", { id: firstId });
      await runtime.flushVectorize();
      expect(fake.deletes.length).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  test("启动时把已有文档全量同步到 Vectorize", async () => {
    const { runtime, db, sql } = createTestRuntime({ schema, modules });
    let fake: ReturnType<typeof createFakeVectorize>;
    try {
      await seed(runtime);
      fake = createFakeVectorize();
      const restarted = new Runtime({
        docStore: sqliteStore(),
        sql,
        schema,
        modules,
        vectorize: { index: fake.fake },
      });
      await restarted.loadBackends();
      expect(fake.upserts).toHaveLength(3);
    } finally {
      db.close();
    }
  });

  test("Vectorize 查询失败时回退本地索引", async () => {
    let fail = true;
    const fake: VectorizeIndexLike = {
      async upsert() {},
      async deleteByIds() {},
      async query() {
        if (fail) throw new Error("vectorize down");
        return { matches: [] };
      },
    };
    const { runtime, db } = createTestRuntime({
      schema,
      modules,
      vectorize: { index: fake },
    });
    try {
      await seed(runtime);
      fail = true;
      const fallback = (
        await runtime.runPublicQuery("docs:search", {
          vector: [1, 0, 0],
          limit: 1,
        })
      ).result as Array<{ _id: string }>;
      expect(fallback).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test("schema 解析 vectorIndex()", () => {
    const table = readSchema(schema).tables.get("docs")!;
    expect(table.vectorIndexes?.get("by_embedding")).toEqual({
      name: "by_embedding",
      vectorField: "embedding",
      dimensions: 3,
      filterFields: ["channel"],
    });
  });

  test("按 cosine similarity 返回 top-k 与 filter", async () => {
    const { runtime, db } = createTestRuntime({ schema, modules });
    try {
      await seed(runtime);
      const results = (
        await runtime.runPublicQuery("docs:search", {
          vector: [1, 0, 0],
          limit: 2,
        })
      ).result as Array<{ _id: string; _score: number }>;
      expect(results).toHaveLength(2);
      expect(results[0]!._score).toBeCloseTo(1);
      expect(results[1]!._score).toBeGreaterThan(0.99);

      const filtered = (
        await runtime.runPublicQuery("docs:search", {
          vector: [1, 0, 0],
          limit: 10,
          channel: "news",
        })
      ).result as Array<{ _id: string; _score: number }>;
      expect(filtered).toHaveLength(1);
      expect(filtered[0]!._score).toBeCloseTo(0);
    } finally {
      db.close();
    }
  });

  test("mutation 内也可以调用 ctx.vectorSearch", async () => {
    const { runtime, db } = createTestRuntime({ schema, modules });
    try {
      await seed(runtime);
      const outcome = await runtime.runPublicMutation("docs:searchInMutation", {
        vector: [1, 0, 0],
      });
      const results = outcome.result as Array<{ _id: string; _score: number }>;
      expect(Array.isArray(results)).toBe(true);
      expect(results.length).toBe(3);
    } finally {
      db.close();
    }
  });

  test("维度 / limit 非法时报错", async () => {
    const { runtime, db } = createTestRuntime({ schema, modules });
    try {
      await expect(
        runtime.runPublicQuery("docs:search", { vector: [1, 0] }),
      ).rejects.toThrow(/dimensions/);
      await expect(
        runtime.runPublicQuery("docs:search", {
          vector: [1, 0, 0],
          limit: 0,
        }),
      ).rejects.toThrow(/limit/);
      await expect(
        runtime.runPublicQuery("docs:search", {
          vector: [1, 0, 0],
          limit: 300,
        }),
      ).rejects.toThrow(/<= 256/);
    } finally {
      db.close();
    }
  });

  test("向量索引持久化，Runtime 重启后仍可搜索并计量字节", async () => {
    const { runtime, db, sql } = createTestRuntime({ schema, modules });
    try {
      await seed(runtime);
      await runtime.flushExecutionLogs();
      const before = (
        await runtime.runPublicQuery("docs:search", {
          vector: [1, 0, 0],
          limit: 2,
        })
      ).result as Array<{ _id: string }>;
      const log = runtime
        .getAllExecutionLogs()
        .find((entry) => entry.path === "docs:search");
      expect(log!.usageStats.vectorIndexReadQueryBytes).toBeGreaterThan(0);

      const rows = sql.exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM _vultro_vector_entries",
      );
      expect(Number(rows[0]?.n ?? 0)).toBeGreaterThan(0);

      const restarted = new Runtime({ sql, schema, modules, docStore: sqliteStore() });
      await restarted.loadBackends();
      const after = (
        await restarted.runPublicQuery("docs:search", {
          vector: [1, 0, 0],
          limit: 2,
        })
      ).result as Array<{ _id: string }>;
      expect(after.map((entry) => entry._id)).toEqual(before.map((entry) => entry._id));

      // 清空向量表后结果为空，证明查询走持久化索引而不是全表扫描。
      sql.exec("DELETE FROM _vultro_vector_entries");
      const indexed = (
        await restarted.runPublicQuery("docs:search", {
          vector: [1, 0, 0],
          limit: 2,
        })
      ).result as Array<{ _id: string }>;
      expect(indexed).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("D1 持久化向量条目并可在重新 load 后读取", async () => {
    const db = new Database(":memory:");
    const d1 = createFakeD1();
    const store = new AsyncCachedDocumentStore(readSchema(schema), d1);
    await store.load();

    const tx = new (await import("../src/d1-query.ts")).D1AsyncTransaction(
      store as never,
      store.nextCommitTs(),
    );
    tx.insert("docs", {
      text: "x axis",
      channel: "general",
      embedding: [1, 0, 0],
    });
    tx.insert("docs", {
      text: "y axis",
      channel: "news",
      embedding: [0, 1, 0],
    });
    await tx.commit();

    const table = store.getTable("docs");
    const index = table.vectorIndexes!.get("by_embedding")!;
    const entries = await store.vectorEntries(table, index);
    expect(entries).toHaveLength(2);
    expect(entries![0]!.vector).toHaveLength(3);

    const restarted = new AsyncCachedDocumentStore(readSchema(schema), d1);
    await restarted.load();
    const table2 = restarted.getTable("docs");
    const index2 = table2.vectorIndexes!.get("by_embedding")!;
    const reloaded = await restarted.vectorEntries(table2, index2);
    expect(reloaded).toHaveLength(2);
    db.close();
  });
});
