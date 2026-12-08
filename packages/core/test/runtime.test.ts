import { describe, expect, test } from "bun:test";
import { anyApi as convexApi, defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  action,
  internalMutation,
  internalQuery,
  makeFunctionReference,
  mutation,
  query,
} from "../src/index.ts";
import { Runtime } from "../src/runtime.ts";
import { createTestRuntime } from "./helpers.ts";
import { sqliteStore } from "../../docstore-sqlite/src/index.ts";
import "../../docstore-sqlite/src/runtime.ts";

const schema = defineSchema({
  messages: defineTable({
    body: v.string(),
    channel: v.string(),
    score: v.number(),
  }).index("by_channel", ["channel"]),
  users: defineTable({ name: v.string() }),
  links: defineTable({ messageId: v.id("messages") }),
});

const helper = internalMutation({
  args: { body: v.string(), channel: v.string() },
  handler: async (ctx: any, args: { body: string; channel: string }) => {
    return ctx.db.insert("messages", {
      body: args.body,
      channel: args.channel,
      score: 1,
    });
  },
});

const secret = internalQuery({
  args: {},
  handler: async (ctx: any) => ctx.db.query("messages").collect(),
});

const modules = {
  messages: {
    send: mutation({
      args: {
        body: v.string(),
        channel: v.optional(v.string()),
      },
      handler: async (ctx: any, args: { body: string; channel?: string }) => {
        return ctx.db.insert("messages", {
          body: args.body,
          channel: args.channel ?? "general",
          score: 1,
        });
      },
    }),
    list: query({
      args: { channel: v.optional(v.string()) },
      handler: async (ctx: any, args: { channel?: string }) => {
        let dbQuery = ctx.db.query("messages");
        if (args.channel) {
          dbQuery = dbQuery.withIndex("by_channel", (q: any) =>
            q.eq("channel", args.channel),
          );
        }
        return dbQuery.order("desc").take(50);
      },
    }),
    get: query({
      args: { id: v.id("messages") },
      handler: async (ctx: any, args: { id: string }) => ctx.db.get(args.id),
    }),
    replaceMessage: mutation({
      args: { id: v.id("messages"), body: v.string() },
      handler: async (ctx: any, args: { id: string; body: string }) => {
        await ctx.db.replace(args.id, {
          body: args.body,
          channel: "replaced",
          score: 9,
        });
      },
    }),
    deleteMessage: mutation({
      args: { id: v.id("messages") },
      handler: async (ctx: any, args: { id: string }) => {
        await ctx.db.delete(args.id);
      },
    }),
    getOldApi: query({
      args: { id: v.id("messages") },
      handler: async (ctx: any, args: { id: string }) => ctx.db.get("messages", args.id),
    }),
    readYourWrites: mutation({
      args: { body: v.string() },
      handler: async (ctx: any, args: { body: string }) => {
        const id = await ctx.db.insert("messages", {
          body: args.body,
          channel: "general",
          score: 1,
        });
        const all = await ctx.db.query("messages").collect();
        return { id, count: all.length };
      },
    }),
    nested: mutation({
      args: { body: v.string() },
      handler: async (ctx: any, args: { body: string }) => {
        const id = await ctx.runMutation(makeFunctionReference("messages:helper"), {
          body: args.body,
          channel: "nested",
        });
        const seen = await ctx.db.get(id);
        const all = await ctx.runQuery(makeFunctionReference("messages:secret"), {});
        return { id, seen, total: all.length };
      },
    }),
    helper,
    secret,
    failing: mutation({
      args: {},
      handler: async (ctx: any) => {
        await ctx.db.insert("messages", { body: "ghost", channel: "general", score: 1 });
        throw new Error("boom");
      },
    }),
    indexReadYourWrites: mutation({
      args: {},
      handler: async (ctx: any) => {
        const id = await ctx.db.insert("messages", {
          body: "index-ryw",
          channel: "a",
          score: 1,
        });
        // After changing an indexed field, query by the new value right away inside
        // the same mutation. The index entry is not persisted yet, so the query engine
        // has to fall back to the transaction overlay.
        await ctx.db.patch(id, { channel: "b" });
        const docs = await ctx.db
          .query("messages")
          .withIndex("by_channel", (q: any) => q.eq("channel", "b"))
          .collect();
        return docs.map((doc: any) => doc.body);
      },
    }),
    normalize: query({
      args: { id: v.id("messages") },
      handler: async (ctx: any, args: { id: string }) => ({
        right: ctx.db.normalizeId("messages", args.id),
        wrong: ctx.db.normalizeId("users", args.id),
      }),
    }),
    createUser: mutation({
      args: { name: v.string() },
      handler: async (ctx: any, args: { name: string }) =>
        ctx.db.insert("users", { name: args.name }),
    }),
    linkMessage: mutation({
      args: { messageId: v.id("messages") },
      handler: async (ctx: any, args: { messageId: string }) =>
        ctx.db.insert("links", { messageId: args.messageId }),
    }),
    badReturn: query({
      args: {},
      returns: v.string(),
      handler: async () => 42 as never,
    }),
    absurdArgs: mutation({
      args: { body: v.string() },
      handler: async () => null,
    }),
    actionSend: action({
      args: { body: v.string() },
      handler: async (ctx: any, args: { body: string }) => {
        return ctx.runMutation(makeFunctionReference("messages:send"), {
          body: args.body,
          channel: "from-action",
        });
      },
    }),
    actionRead: action({
      args: {},
      handler: async (ctx: any) => {
        const docs = await ctx.runQuery(makeFunctionReference("messages:list"), {});
        return docs.length;
      },
    }),
    // Uses the official convex/server anyApi proxy (equivalent to
    // `api.messages.send`) to verify function reference resolution is fully
    // compatible with the Convex client.
    actionWithApiProxy: action({
      args: { body: v.string() },
      handler: async (ctx: any, args: { body: string }) => {
        const apiProxy = convexApi as any;
        await ctx.runMutation(apiProxy.messages.send, {
          body: args.body,
          channel: "api-proxy",
        });
        const docs = await ctx.runQuery(apiProxy.messages.list, {});
        return docs.length;
      },
    }),
  },
};

function setup() {
  return createTestRuntime({ schema, modules });
}

describe("Runtime function execution", () => {
  test("a query reads what a mutation wrote, with complete system fields", async () => {
    const { runtime, db } = setup();
    const id = await runtime.runPublicMutation("messages:send", {
      body: "hello",
      channel: "general",
    });
    expect(typeof id.result).toBe("string");

    const list = await runtime.runPublicQuery("messages:list", {});
    expect(list.result).toHaveLength(1);
    const doc = (list.result as any[])[0];
    expect(doc).toMatchObject({
      _id: id.result,
      body: "hello",
      channel: "general",
      score: 1,
    });
    expect(typeof doc._creationTime).toBe("number");
    db.close();
  });

  test("both the old and new db.get call styles work", async () => {
    const { runtime, db } = setup();
    const id = (await runtime.runPublicMutation("messages:send", { body: "x" }))
      .result as string;
    expect((await runtime.runPublicQuery("messages:get", { id })).result).toMatchObject({
      body: "x",
    });
    expect(
      (await runtime.runPublicQuery("messages:getOldApi", { id })).result,
    ).toMatchObject({
      body: "x",
    });
    db.close();
  });

  test("the new two-argument signatures of db.replace / db.delete work", async () => {
    const { runtime, db } = setup();
    const id = (await runtime.runPublicMutation("messages:send", { body: "before" }))
      .result as string;
    await runtime.runPublicMutation("messages:replaceMessage", { id, body: "after" });
    expect((await runtime.runPublicQuery("messages:get", { id })).result).toMatchObject({
      body: "after",
      channel: "replaced",
      score: 9,
    });
    await runtime.runPublicMutation("messages:deleteMessage", { id });
    expect((await runtime.runPublicQuery("messages:get", { id })).result).toBeNull();
    db.close();
  });

  test("a mutation can read its own uncommitted writes", async () => {
    const { runtime, db } = setup();
    const result = await runtime.runPublicMutation("messages:readYourWrites", {
      body: "ryw",
    });
    expect(result.result).toMatchObject({ count: 1 });
    const list = await runtime.runPublicQuery("messages:list", {});
    expect(list.result).toHaveLength(1);
    db.close();
  });

  test("nested mutations share one transaction and commit together", async () => {
    const { runtime, db } = setup();
    const result = await runtime.runPublicMutation("messages:nested", { body: "child" });
    expect(result.result).toMatchObject({
      total: 1,
      seen: { body: "child", channel: "nested" },
    });
    const list = await runtime.runPublicQuery("messages:list", {});
    expect(list.result).toHaveLength(1);
    db.close();
  });

  test("a throwing mutation leaves no writes behind", async () => {
    const { runtime, db } = setup();
    await expect(runtime.runPublicMutation("messages:failing", {})).rejects.toThrow(
      "boom",
    );
    expect((await runtime.runPublicQuery("messages:list", {})).result).toHaveLength(0);
    db.close();
  });

  test("argument and return value validation take effect", async () => {
    const { runtime, db } = setup();
    await expect(
      runtime.runPublicMutation("messages:send", { body: 1 } as never),
    ).rejects.toThrow(/expected string/);
    await expect(
      runtime.runPublicMutation("messages:send", { body: "x", extra: 1 } as never),
    ).rejects.toThrow(/unexpected field/);
    await expect(runtime.runPublicQuery("messages:badReturn", {})).rejects.toThrow(
      /expected string/,
    );
    db.close();
  });

  test("internal functions cannot be called from the public API but can be called by other functions", async () => {
    const { runtime, db } = setup();
    await expect(runtime.runPublicQuery("messages:secret", {})).rejects.toThrow(
      /internal/,
    );
    const result = await runtime.runQuery("messages:secret", {});
    expect(result.result).toEqual([]);
    db.close();
  });

  test("an action can write to the database through ctx.runMutation", async () => {
    const { runtime, db } = setup();
    const result = await runtime.runPublicAction("messages:actionSend", {
      body: "from action",
    });
    expect(typeof result.result).toBe("string");
    const list = await runtime.runPublicQuery("messages:list", {});
    expect((list.result as any[])[0]).toMatchObject({
      body: "from action",
      channel: "from-action",
    });
    db.close();
  });

  test("concurrent mutations are serialized and version numbers strictly increase", async () => {
    const { runtime, db } = setup();
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        runtime.runPublicMutation("messages:send", { body: `msg-${index}` }),
      ),
    );
    const ids = new Set(results.map((item) => item.result));
    expect(ids.size).toBe(10);
    const versions = results.map((item) => item.version);
    expect([...versions].sort((a, b) => a - b)).toEqual(versions);
    expect(new Set(versions).size).toBe(10);
    expect((await runtime.runPublicQuery("messages:list", {})).result).toHaveLength(10);
    db.close();
  });

  test("a query returning an unconsumed Query object is rejected", async () => {
    const { runtime, db } = createTestRuntime({
      schema,
      modules: {
        messages: {
          bad: query({
            args: {},
            handler: (ctx: any) => ctx.db.query("messages"),
          }),
        },
      },
    });
    await expect(runtime.runPublicQuery("messages:bad", {})).rejects.toThrow(
      /Query object/,
    );
    db.close();
  });

  test("after editing an indexed field inside a transaction, querying by the new value still hits", async () => {
    const { runtime, db } = setup();
    const result = await runtime.runPublicMutation("messages:indexReadYourWrites", {});
    expect(result.result).toEqual(["index-ryw"]);
    db.close();
  });

  test("normalizeId checks that an id belongs to the target table", async () => {
    const { runtime, db } = setup();
    const id = (await runtime.runPublicMutation("messages:send", { body: "x" }))
      .result as string;
    const result = await runtime.runPublicQuery("messages:normalize", { id });
    expect(result.result).toEqual({ right: id, wrong: null });
    db.close();
  });

  test("v.id validation rejects ids from other tables", async () => {
    const { runtime, db } = setup();
    const userId = (
      await runtime.runPublicMutation("messages:createUser", { name: "Alice" })
    ).result as string;
    await expect(runtime.runPublicQuery("messages:get", { id: userId })).rejects.toThrow(
      /id<messages>/,
    );
    await expect(
      runtime.runPublicMutation("messages:linkMessage", { messageId: userId }),
    ).rejects.toThrow(/id<messages>/);

    // A correct table id can be written to a reference field as usual.
    const messageId = (
      await runtime.runPublicMutation("messages:send", { body: "target" })
    ).result as string;
    const linkId = (
      await runtime.runPublicMutation("messages:linkMessage", { messageId })
    ).result;
    expect(typeof linkId).toBe("string");
    db.close();
  });

  test("ctx.runQuery in an action reads the query result", async () => {
    const { runtime, db } = setup();
    const result = await runtime.runPublicAction("messages:actionRead", {});
    expect(result.result).toBe(0);
    db.close();
  });

  test("the official api proxy (anyApi) works as a function reference passed to ctx", async () => {
    const { runtime, db } = setup();
    const result = await runtime.runPublicAction("messages:actionWithApiProxy", {
      body: "via-api-proxy",
    });
    expect(result.result).toBe(1);
    const list = await runtime.runPublicQuery("messages:list", {});
    expect((list.result as any[])[0]).toMatchObject({
      body: "via-api-proxy",
      channel: "api-proxy",
    });
    db.close();
  });

  test("runQueryBatch shares one snapshot and filters internal functions by publicOnly", async () => {
    const { runtime, db } = setup();
    await runtime.runPublicMutation("messages:send", { body: "batch" });

    const batch = await runtime.runQueryBatch([
      { path: "messages:list", args: {}, publicOnly: true },
      { path: "messages:secret", args: {}, publicOnly: true },
    ]);
    expect(batch).toHaveLength(2);
    expect(batch[0]).toMatchObject({ ok: true });
    expect((batch[0]!.result as any[])[0]).toMatchObject({ body: "batch" });
    expect(batch[1]).toMatchObject({ ok: false });
    expect((batch[1]!.error as Error).message).toContain("internal");
    db.close();
  });

  test("execution logs persist, so usage is not reset after rebuilding the Runtime", async () => {
    const { runtime, db, sql } = setup();
    await runtime.runPublicMutation("messages:send", {
      body: "persisted",
      channel: "general",
    });
    await runtime.runPublicQuery("messages:list", {});
    await runtime.flushExecutionLogs();

    const before = runtime.getAllExecutionLogs();
    expect(before).toHaveLength(2);
    expect(before.map((entry) => entry.path)).toEqual(["messages:list", "messages:send"]);

    // Rebuild the Runtime on the same SQLite connection to simulate a Durable Object
    // restart.
    const restarted = new Runtime({ sql, schema, modules, docStore: sqliteStore() });
    const after = restarted.getAllExecutionLogs();
    expect(after).toHaveLength(2);
    expect(after.map((entry) => entry.path)).toEqual(before.map((entry) => entry.path));
    expect(restarted.usageStats().totals.invocations).toBe(2);
    expect(
      after.find((entry) => entry.path === "messages:send")?.usageStats
        .databaseWriteDocuments,
    ).toBe(1);

    restarted.clearExecutionLogs();
    const cleared = new Runtime({ sql, schema, modules, docStore: sqliteStore() });
    expect(cleared.getAllExecutionLogs()).toHaveLength(0);
    db.close();
  });

  test("unknown functions and type mismatches raise errors", async () => {
    const { runtime, db } = setup();
    await expect(runtime.runPublicQuery("messages:missing", {})).rejects.toThrow(
      /not registered/,
    );
    await expect(runtime.runPublicQuery("messages:send", { body: "x" })).rejects.toThrow(
      /mutation/,
    );
    db.close();
  });
});
