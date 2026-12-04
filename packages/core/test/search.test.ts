import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { mutation, query } from "../src/index.ts";
import type { D1DatabaseLike, D1PreparedStatementLike } from "../src/d1.ts";
import { AsyncCachedDocumentStore } from "../src/index.ts";
import {
  D1AsyncQueryBuilder,
  D1AsyncTransaction,
  type D1AsyncStoreLike,
} from "../src/d1-query.ts";
import { Runtime } from "../src/runtime.ts";
import { readSchema } from "../src/schema.ts";
import { createSqlExecutorFromQueryable } from "../src/sql.ts";
import { currentUsageFromLogs } from "../src/usage-limits.ts";
import { createTestRuntime } from "./helpers.ts";
import { sqliteStore } from "../../docstore-sqlite/src/index.ts";
import "../../docstore-sqlite/src/runtime.ts";

const schema = defineSchema({
  messages: defineTable({
    body: v.string(),
    channel: v.string(),
  }).searchIndex("search_body", {
    searchField: "body",
    filterFields: ["channel"],
  }),
});

const modules = {
  messages: {
    add: mutation({
      args: { body: v.string(), channel: v.string() },
      handler: async (ctx: any, args: { body: string; channel: string }) =>
        ctx.db.insert("messages", args),
    }),
    search: query({
      args: { term: v.string(), channel: v.optional(v.string()) },
      handler: async (ctx: any, args: { term: string; channel?: string }) => {
        const builder = ctx.db
          .query("messages")
          .withSearchIndex("search_body", (q: any) => {
            const searched = q.search("body", args.term);
            return args.channel ? searched.eq("channel", args.channel) : searched;
          });
        return builder.collect();
      },
    }),
    searchPaginate: query({
      args: {
        term: v.string(),
        numItems: v.number(),
        cursor: v.optional(v.union(v.string(), v.null())),
      },
      handler: async (
        ctx: any,
        args: { term: string; numItems: number; cursor?: string | null },
      ) =>
        ctx.db
          .query("messages")
          .withSearchIndex("search_body", (q: any) => q.search("body", args.term))
          .paginate({
            numItems: args.numItems,
            cursor: args.cursor ?? null,
          }),
    }),
    badFilter: query({
      args: {},
      handler: async (ctx: any) =>
        ctx.db
          .query("messages")
          .withSearchIndex("search_body", (q: any) =>
            q.search("body", "hello").eq("body", "hello"),
          )
          .collect(),
    }),
    noSearch: query({
      args: {},
      handler: async (ctx: any) =>
        ctx.db
          .query("messages")
          .withSearchIndex("search_body", () => {})
          .collect(),
    }),
  },
};

/** 用 bun:sqlite 模拟异步 D1 的 prepare/bind/all/run。 */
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
  await runtime.runPublicMutation("messages:add", {
    body: "hello world",
    channel: "general",
  });
  await runtime.runPublicMutation("messages:add", {
    body: "hello convex",
    channel: "news",
  });
  await runtime.runPublicMutation("messages:add", {
    body: "unrelated text",
    channel: "general",
  });
}

describe("Convex 全文搜索索引", () => {
  test("schema 解析 searchIndex()", () => {
    const table = readSchema(schema).tables.get("messages")!;
    expect(table.searchIndexes?.get("search_body")).toEqual({
      name: "search_body",
      searchField: "body",
      filterFields: ["channel"],
    });
  });

  test("大小写不敏感的前缀匹配 + filterFields 等值过滤", async () => {
    const { runtime, db } = createTestRuntime({ schema, modules });
    try {
      await seed(runtime);

      const hello = (await runtime.runPublicQuery("messages:search", { term: "HEL" }))
        .result as Array<{ body: string }>;
      expect(hello.map((doc) => doc.body).sort()).toEqual([
        "hello convex",
        "hello world",
      ]);

      const world = (await runtime.runPublicQuery("messages:search", { term: "wor" }))
        .result as Array<{ body: string }>;
      expect(world).toHaveLength(1);
      expect(world[0]!.body).toBe("hello world");

      const filtered = (
        await runtime.runPublicQuery("messages:search", {
          term: "hello",
          channel: "news",
        })
      ).result as Array<{ body: string }>;
      expect(filtered).toHaveLength(1);
      expect(filtered[0]!.body).toBe("hello convex");
    } finally {
      db.close();
    }
  });

  test("searchQueryGb 从真实搜索读取字节计量", async () => {
    const { runtime, db } = createTestRuntime({ schema, modules });
    try {
      await seed(runtime);
      await runtime.runPublicQuery("messages:search", { term: "hello" });

      const log = runtime
        .getAllExecutionLogs()
        .find((entry) => entry.path === "messages:search");
      expect(log).toBeDefined();
      expect(log!.usageStats.textIndexQueryBytes).toBeGreaterThan(0);

      const usage = currentUsageFromLogs(runtime.getAllExecutionLogs());
      expect(usage.searchQueryGb.usage.current_day).toBeGreaterThan(0);
      expect(usage.searchQueryGb.usage.current_month).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  test("搜索在 Runtime 重建后仍可查询", async () => {
    const { runtime, db, sql } = createTestRuntime({ schema, modules });
    try {
      await seed(runtime);
      await runtime.flushExecutionLogs();
      const tokenCount = () =>
        Number(
          sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM _vultro_search_tokens")[0]
            ?.n ?? 0,
        );
      expect(tokenCount()).toBeGreaterThan(0);
      const before = (await runtime.runPublicQuery("messages:search", { term: "hello" }))
        .result as Array<{ body: string }>;

      const restarted = new Runtime({ sql, schema, modules, docStore: sqliteStore() });
      await restarted.loadBackends();
      // 倒排 token 是持久化表，重建 Runtime 后仍然存在。
      expect(tokenCount()).toBeGreaterThan(0);
      const after = (await restarted.runPublicQuery("messages:search", { term: "hello" }))
        .result as Array<{ body: string }>;
      expect(after.map((doc) => doc.body).sort()).toEqual(
        before.map((doc) => doc.body).sort(),
      );
    } finally {
      db.close();
    }
  });

  test("token 中的 _ 不会被 LIKE 当成通配符", async () => {
    const { runtime, db } = createTestRuntime({ schema, modules });
    try {
      await runtime.runPublicMutation("messages:add", {
        body: "under_score value",
        channel: "general",
      });
      await runtime.runPublicMutation("messages:add", {
        body: "underXscore value",
        channel: "general",
      });
      const results = (
        await runtime.runPublicQuery("messages:search", { term: "under_" })
      ).result as Array<{ body: string }>;
      expect(results.map((doc) => doc.body)).toEqual(["under_score value"]);
    } finally {
      db.close();
    }
  });

  test("搜索结果可以分页", async () => {
    const { runtime, db } = createTestRuntime({ schema, modules });
    try {
      await seed(runtime);
      const first = (
        await runtime.runPublicQuery("messages:searchPaginate", {
          term: "hello",
          numItems: 1,
        })
      ).result as {
        page: Array<{ body: string }>;
        isDone: boolean;
        continueCursor: string;
      };
      expect(first.page).toHaveLength(1);
      expect(first.isDone).toBe(false);

      const second = (
        await runtime.runPublicQuery("messages:searchPaginate", {
          term: "hello",
          numItems: 1,
          cursor: first.continueCursor,
        })
      ).result as {
        page: Array<{ body: string }>;
        isDone: boolean;
      };
      expect(second.page).toHaveLength(1);
      expect(second.isDone).toBe(true);
      expect(second.page[0]!.body).not.toBe(first.page[0]!.body);
    } finally {
      db.close();
    }
  });

  test("只读搜索查询使用持久化倒排表而不是全表扫描", async () => {
    const { runtime, db, sql } = createTestRuntime({ schema, modules });
    try {
      await seed(runtime);
      const before = (await runtime.runPublicQuery("messages:search", { term: "hello" }))
        .result as Array<{ body: string }>;
      expect(before.length).toBeGreaterThan(0);

      // 故意清空 token 表：如果查询仍然扫描文档，会继续返回结果；
      // 使用倒排索引时则没有候选文档。
      sql.exec("DELETE FROM _vultro_search_tokens");
      const after = (await runtime.runPublicQuery("messages:search", { term: "hello" }))
        .result as Array<{ body: string }>;
      expect(after).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("未声明的 filter 字段与缺失 search() 会报错", async () => {
    const { runtime, db } = createTestRuntime({ schema, modules });
    try {
      await expect(runtime.runPublicQuery("messages:badFilter", {})).rejects.toThrow(
        /does not allow filtering/,
      );
      await expect(runtime.runPublicQuery("messages:noSearch", {})).rejects.toThrow(
        /requires search/,
      );
    } finally {
      db.close();
    }
  });

  test("D1 异步 QueryBuilder 同样支持 withSearchIndex/search", async () => {
    const db = new Database(":memory:");
    const d1 = createFakeD1();
    const store = new AsyncCachedDocumentStore(readSchema(schema), d1);
    await store.load();
    const asyncStore = store as unknown as D1AsyncStoreLike;

    const write = new D1AsyncTransaction(asyncStore, store.nextCommitTs());
    write.insert("messages", { body: "hello world", channel: "general" });
    write.insert("messages", { body: "hello convex", channel: "news" });
    write.insert("messages", { body: "unrelated text", channel: "general" });
    await write.commit();

    const read = new D1AsyncTransaction(asyncStore, store.nextCommitTs(), true);
    const results = (await new D1AsyncQueryBuilder(read, "messages")
      .withSearchIndex("search_body", (q) =>
        q.search("body", "hello").eq("channel", "general"),
      )
      .collect()) as unknown as Array<{ body: string }>;
    expect(results.map((doc) => doc.body)).toEqual(["hello world"]);
    expect(read.usageStats().textIndexQueryBytes).toBeGreaterThan(0);

    // 倒排表真实写入 D1；重新 load 后仍可搜索。
    const tokenCount = await d1
      .prepare("SELECT COUNT(*) AS n FROM _vultro_search_tokens")
      .all<{ n: number }>();
    expect(Number(tokenCount.results?.[0]?.n ?? 0)).toBeGreaterThan(0);
    const restarted = new AsyncCachedDocumentStore(readSchema(schema), d1);
    await restarted.load();
    const readAgain = new D1AsyncTransaction(
      restarted as unknown as D1AsyncStoreLike,
      restarted.nextCommitTs(),
      true,
    );
    const after = (await new D1AsyncQueryBuilder(readAgain, "messages")
      .withSearchIndex("search_body", (q) =>
        q.search("body", "hello").eq("channel", "general"),
      )
      .collect()) as unknown as Array<{ body: string }>;
    expect(after.map((doc) => doc.body)).toEqual(["hello world"]);
    db.close();
  });
});
