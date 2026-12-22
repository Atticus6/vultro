/**
 * @flat/test 的测试用例：覆盖 schema 发现、query / mutation / action、
 * internal 函数、事务回滚、身份、版本回调、模块名归一化与关闭语义。
 */

import { describe, expect, test } from "bun:test";

import {
  action,
  createHttpHandler,
  httpAction,
  internalMutation,
  internalQuery,
  makeFunctionReference,
  mutation,
  query,
} from "@vultro/core";
import { defineSchema, defineTable, httpRouter } from "convex/server";
import { v } from "convex/values";

import {
  createTestBackend,
  createTestFlat,
  createTestRuntime,
  normalizeModules,
  normalizeTestIdentity,
} from "../src/index.ts";

const schema = defineSchema({
  messages: defineTable({ body: v.string() }).index("by_body", ["body"]),
});

const messages = {
  send: mutation({
    args: { body: v.string() },
    handler: async (ctx: any, args: { body: string }) =>
      ctx.db.insert("messages", { body: args.body }),
  }),
  list: query({
    args: {},
    handler: async (ctx: any) =>
      ctx.db.query("messages").order("desc").take(50),
  }),
  whoami: query({
    args: {},
    handler: async (ctx: any) => ctx.auth.getUserIdentity(),
  }),
  internalList: internalQuery({
    args: {},
    handler: async (ctx: any) => ctx.db.query("messages").collect(),
  }),
  fail: mutation({
    args: {},
    handler: async (ctx: any) => {
      await ctx.db.insert("messages", { body: "ghost" });
      throw new Error("boom");
    },
  }),
  internalSend: internalMutation({
    args: { body: v.string() },
    handler: async (ctx: any, args: { body: string }) =>
      ctx.db.insert("messages", { body: args.body }),
  }),
  sendFromAction: action({
    args: { body: v.string() },
    handler: async (ctx: any, args: { body: string }) =>
      ctx.runMutation("messages:send", { body: args.body }),
  }),
};

/** `api.messages.send` 的等价物：运行时就是 "messages:send"。 */
const api = {
  messages: {
    send: makeFunctionReference("messages:send"),
    list: makeFunctionReference("messages:list"),
    whoami: makeFunctionReference("messages:whoami"),
  },
};

function create(
  modules?: Record<string, unknown>,
  identity?: Record<string, unknown>,
) {
  return createTestBackend({
    modules: modules ?? {
      "messages.ts": messages,
      "schema.ts": { default: schema },
    },
    identity: identity as never,
  });
}

describe("@flat/test createTestBackend", () => {
  test("自动发现 schema，支持 query / mutation 与函数引用", async () => {
    const t = create();
    try {
      const id = await t.mutation("messages:send", { body: "hello" });
      expect(typeof id).toBe("string");
      expect(await t.query("messages:list")).toHaveLength(1);
      expect(await t.query(api.messages.list)).toMatchObject([
        { body: "hello" },
      ]);
      expect(
        await t.query(makeFunctionReference("messages:list")),
      ).toHaveLength(1);
    } finally {
      await t.close();
    }
  });

  test("模块 key 归一化：带目录 / 扩展名也能注册成 messages", async () => {
    const t = create({
      "../convex/messages.ts": messages,
      "schema.ts": { default: schema },
    });
    try {
      await t.mutation("messages:send", { body: "nested" });
      expect(await t.query("messages:list")).toMatchObject([
        { body: "nested" },
      ]);
    } finally {
      await t.close();
    }
  });

  test("测试调用方可以直接跑 internal 函数", async () => {
    const t = create();
    try {
      await t.mutation(makeFunctionReference("messages:internalSend"), {
        body: "internal",
      });
      expect(
        await t.query(makeFunctionReference("messages:internalList")),
      ).toHaveLength(1);
    } finally {
      await t.close();
    }
  });

  test("t.run 在真实事务里执行，抛错回滚", async () => {
    const t = create();
    try {
      const id = await t.run((ctx) =>
        ctx.db.insert("messages", { body: "seeded" }),
      );
      expect(typeof id).toBe("string");
      expect(await t.query("messages:list")).toHaveLength(1);

      await expect(
        t.run(async (ctx) => {
          await ctx.db.insert("messages", { body: "ghost" });
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect(await t.query("messages:list")).toHaveLength(1);
    } finally {
      await t.close();
    }
  });

  test("mutation 抛错时不落库", async () => {
    const t = create();
    try {
      await expect(t.mutation("messages:fail", {})).rejects.toThrow("boom");
      expect(await t.query("messages:list")).toHaveLength(0);
    } finally {
      await t.close();
    }
  });

  test("withIdentity 注入 ctx.auth 身份", async () => {
    const t = create();
    try {
      const asAda = t.withIdentity({
        subject: "ada",
        email: "ada@example.com",
      });
      expect(await asAda.query("messages:whoami")).toMatchObject({
        subject: "ada",
        email: "ada@example.com",
        issuer: "https://flat-test.example",
        tokenIdentifier: "https://flat-test.example|ada",
      });
      expect(await t.query("messages:whoami")).toBeNull();
    } finally {
      await t.close();
    }
  });

  test("action 可以通过 ctx.runMutation 调用 mutation", async () => {
    const t = create();
    try {
      await t.action("messages:sendFromAction", { body: "from action" });
      expect(await t.query("messages:list")).toMatchObject([
        { body: "from action" },
      ]);
    } finally {
      await t.close();
    }
  });

  test("backend 相互隔离、close 幂等、关闭后不可用", async () => {
    const a = create();
    const b = create();
    try {
      await a.mutation("messages:send", { body: "only-a" });
      expect(await a.query("messages:list")).toHaveLength(1);
      expect(await b.query("messages:list")).toHaveLength(0);
    } finally {
      await a.close();
      await b.close();
    }
    await a.close();
    await expect(a.query("messages:list")).rejects.toThrow(/closed/);
  });

  test("重复 close 返回同一个清理 Promise，并等待数据库释放", async () => {
    const t = create();
    const first = t.close();
    const second = t.close();
    expect(second).toBe(first);
    await Promise.all([first, second]);
    expect(() => t.db.execSync("SELECT 1")).toThrow();
  });

  test("lazy schema 在创建数据库前同步拒绝", () => {
    expect(() =>
      createTestBackend({
        modules: {
          "schema.ts": () => schema,
        },
      }),
    ).toThrow("Schema module is a lazy loader");
  });

  test("onCommit 版本号与 createTestRuntime / createTestFlat 别名", async () => {
    const versions: number[] = [];
    const t = createTestRuntime({
      modules: { "messages.ts": messages, "schema.ts": { default: schema } },
      onCommit: (version) => versions.push(version),
    });
    try {
      await t.mutation("messages:send", { body: "one" });
      await t.mutation("messages:send", { body: "two" });
      expect(versions).toHaveLength(2);
      expect(versions[1]).toBeGreaterThan(versions[0]!);
    } finally {
      await t.close();
    }
    expect(createTestFlat).toBe(createTestBackend);
  });

  test("components / crons / http 选项会接到 Engine", async () => {
    const counter = {
      schema: defineSchema({
        counters: defineTable({ value: v.number() }),
      }),
      modules: {
        counter: {
          add: mutation({
            args: { value: v.number() },
            returns: v.number(),
            handler: async (ctx: any, args: { value: number }) => {
              await ctx.db.insert("counters", { value: args.value });
              return args.value;
            },
          }),
          read: query({
            args: {},
            returns: v.number(),
            handler: async (ctx: any) =>
              ((await ctx.db.query("counters").first())?.value as number) ?? 0,
          }),
        },
      },
    };

    const router = httpRouter();
    router.route({
      path: "/ping",
      method: "GET",
      handler: httpAction(async () => Response.json({ pong: true })),
    });

    const crons = {
      isCrons: true,
      crons: {
        tick: {
          name: "messages:send",
          args: [{ body: "cron" }],
          schedule: { type: "interval", minutes: 1 },
        },
      },
    };

    const t = createTestBackend({
      modules: { "messages.ts": messages, "schema.ts": { default: schema } },
      components: { counter },
      http: router,
      crons,
    });
    try {
      await t.ready;
      // 组件命名空间。
      await t.runtime.runMutation(
        "counter:add",
        { value: 3 },
        { componentPath: "counter" },
      );
      expect(
        await t.runtime.runQuery(
          "counter:read",
          {},
          { componentPath: "counter" },
        ),
      ).toBe(3);

      // cron 已同步到数据库。
      const rows = (await t.db
        .prepare("SELECT path FROM _convex_crons")
        .all()) as Array<{ path: string }>;
      expect(rows.map((row) => row.path)).toEqual(["messages:send"]);

      // httpRouter 已交给引擎。
      const handler = createHttpHandler(t.runtime);
      const response = await handler(
        new Request("http://localhost/_http/ping"),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ pong: true });
    } finally {
      await t.close();
    }
  });

  test("normalizeTestIdentity 补齐默认 claim", () => {
    const identity = normalizeTestIdentity({ email: "x@example.com" });
    expect(identity.issuer).toBe("https://flat-test.example");
    expect(identity.subject).toStartWith("test-user-");
    expect(identity.tokenIdentifier).toBe(
      `https://flat-test.example|${identity.subject}`,
    );
  });
});

describe("normalizeModules", () => {
  test("keeps convex subdirectories as module namespaces", () => {
    expect(
      Object.keys(
        normalizeModules({
          "../convex/admin/messages.ts": {},
          "../convex/public/messages.ts": {},
        }),
      ),
    ).toEqual(["admin/messages", "public/messages"]);
  });
});
