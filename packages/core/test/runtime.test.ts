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
        // 修改索引字段后，在同一个 mutation 内立刻按新值查询。
        // 索引条目此时还没有落库，查询器必须回退到事务 overlay。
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
    // 使用官方 convex/server 的 anyApi 代理（与 `api.messages.send` 等价），
    // 验证函数引用解析与 Convex 客户端完全兼容。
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

describe("Runtime 函数执行", () => {
  test("mutation 写入后 query 能读到，系统字段完整", async () => {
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

  test("db.get 的新旧两种调用方式都可用", async () => {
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

  test("db.replace / db.delete 的新版两参数签名可用", async () => {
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

  test("mutation 内可以读到自己尚未提交的写入", async () => {
    const { runtime, db } = setup();
    const result = await runtime.runPublicMutation("messages:readYourWrites", {
      body: "ryw",
    });
    expect(result.result).toMatchObject({ count: 1 });
    const list = await runtime.runPublicQuery("messages:list", {});
    expect(list.result).toHaveLength(1);
    db.close();
  });

  test("嵌套 mutation 共享同一个事务，最终一起提交", async () => {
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

  test("mutation 抛错时不留下任何写入", async () => {
    const { runtime, db } = setup();
    await expect(runtime.runPublicMutation("messages:failing", {})).rejects.toThrow(
      "boom",
    );
    expect((await runtime.runPublicQuery("messages:list", {})).result).toHaveLength(0);
    db.close();
  });

  test("参数校验与返回值校验生效", async () => {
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

  test("internal 函数不能从公开 API 调用，但可以被其他函数调用", async () => {
    const { runtime, db } = setup();
    await expect(runtime.runPublicQuery("messages:secret", {})).rejects.toThrow(
      /internal/,
    );
    const result = await runtime.runQuery("messages:secret", {});
    expect(result.result).toEqual([]);
    db.close();
  });

  test("action 可以通过 ctx.runMutation 写入数据库", async () => {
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

  test("并发 mutation 被串行化，版本号严格递增", async () => {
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

  test("查询返回未消费的 Query 对象会被拒绝", async () => {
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

  test("事务内修改索引字段后，按新值查询仍能命中", async () => {
    const { runtime, db } = setup();
    const result = await runtime.runPublicMutation("messages:indexReadYourWrites", {});
    expect(result.result).toEqual(["index-ryw"]);
    db.close();
  });

  test("normalizeId 会校验 ID 是否属于目标表", async () => {
    const { runtime, db } = setup();
    const id = (await runtime.runPublicMutation("messages:send", { body: "x" }))
      .result as string;
    const result = await runtime.runPublicQuery("messages:normalize", { id });
    expect(result.result).toEqual({ right: id, wrong: null });
    db.close();
  });

  test("v.id 校验会拒绝其他表的 ID", async () => {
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

    // 正确的表 ID 可以正常写入引用字段。
    const messageId = (
      await runtime.runPublicMutation("messages:send", { body: "target" })
    ).result as string;
    const linkId = (
      await runtime.runPublicMutation("messages:linkMessage", { messageId })
    ).result;
    expect(typeof linkId).toBe("string");
    db.close();
  });

  test("action 的 ctx.runQuery 可以读取 query 结果", async () => {
    const { runtime, db } = setup();
    const result = await runtime.runPublicAction("messages:actionRead", {});
    expect(result.result).toBe(0);
    db.close();
  });

  test("官方 api 代理（anyApi）可作为函数引用传入 ctx", async () => {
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

  test("runQueryBatch 共享快照并按 publicOnly 过滤 internal", async () => {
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

  test("执行日志持久化，重建 Runtime 后 usage 不归零", async () => {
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

    // 用同一个 SQLite 连接重建 Runtime，模拟 Durable Object 重启。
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

  test("未知函数与类型不匹配会报错", async () => {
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
