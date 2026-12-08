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

/** Fakes async D1's prepare/bind/all/run with bun:sqlite. */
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

describe("Convex full-text search indexes", () => {
  test("the schema parses searchIndex()", () => {
    const table = readSchema(schema).tables.get("messages")!;
    expect(table.searchIndexes?.get("search_body")).toEqual({
      name: "search_body",
      searchField: "body",
      filterFields: ["channel"],
    });
  });

  test("case-insensitive prefix matching plus filterFields equality filtering", async () => {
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

  test("searchQueryGb reports byte metering from a real search", async () => {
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

  test("search still works after rebuilding the Runtime", async () => {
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
      // The inverted-index tokens live in a persisted table and survive a Runtime
      // rebuild.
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

  test("an underscore in a token is not treated as a LIKE wildcard", async () => {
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

  test("search results can be paginated", async () => {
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

  test("a read-only search query uses the persisted inverted index instead of a table scan", async () => {
    const { runtime, db, sql } = createTestRuntime({ schema, modules });
    try {
      await seed(runtime);
      const before = (await runtime.runPublicQuery("messages:search", { term: "hello" }))
        .result as Array<{ body: string }>;
      expect(before.length).toBeGreaterThan(0);

      // Deliberately empty the token table: a document scan would still return
      // results, while an inverted-index lookup finds no candidates.
      sql.exec("DELETE FROM _vultro_search_tokens");
      const after = (await runtime.runPublicQuery("messages:search", { term: "hello" }))
        .result as Array<{ body: string }>;
      expect(after).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("an undeclared filter field and a missing search() raise errors", async () => {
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

  test("the D1 async QueryBuilder also supports withSearchIndex/search", async () => {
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

    // The inverted index is really written to D1 and is still searchable after a
    // reload.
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
