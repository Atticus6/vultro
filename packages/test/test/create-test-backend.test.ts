import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  action,
  internalMutation,
  internalQuery,
  makeFunctionReference,
  mutation,
  query,
} from "@vultro/core";
import { createTestBackend, createTestRuntime, normalizeTestIdentity } from "../src/index.ts";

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
    handler: async (ctx: any) => ctx.db.query("messages").order("desc").take(50),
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

function create(identity?: Record<string, unknown>) {
  return createTestBackend({
    modules: { "messages.ts": messages, "schema.ts": { default: schema } },
    identity: identity as never,
  });
}

describe("@vultro/test createTestBackend", () => {
  test("自动读取 schema，并支持 query / mutation", async () => {
    const t = create();
    try {
      const id = await t.mutation("messages:send", { body: "hello" });
      expect(typeof id).toBe("string");
      expect(await t.query("messages:list")).toHaveLength(1);
      expect(await t.query("messages:list")).toMatchObject([{ body: "hello" }]);
    } finally {
      await t.close();
    }
  });

  test("测试调用者可以直接运行 internal query / mutation，并支持函数引用", async () => {
    const t = create();
    try {
      await t.mutation(makeFunctionReference("messages:internalSend"), {
        body: "internal",
      });
      expect(await t.query(makeFunctionReference("messages:internalList"))).toHaveLength(1);
    } finally {
      await t.close();
    }
  });

  test("t.run 在真实事务中执行，抛错会回滚", async () => {
    const t = create();
    try {
      const id = await t.run((ctx) => ctx.db.insert("messages", { body: "seeded" }));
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

  test("withIdentity 注入 ctx.auth 身份", async () => {
    const t = create();
    try {
      const asAda = t.withIdentity({
        subject: "ada",
        email: "ada@example.com",
      });
      const identity = (await asAda.query("messages:whoami")) as any;
      expect(identity).toMatchObject({
        subject: "ada",
        email: "ada@example.com",
        issuer: "https://vultro-test.example",
        tokenIdentifier: "https://vultro-test.example|ada",
      });
      expect((await t.query("messages:whoami"))).toBeNull();
    } finally {
      await t.close();
    }
  });

  test("action 可以调用 ctx.runMutation", async () => {
    const t = create();
    try {
      await t.action("messages:sendFromAction", { body: "from action" });
      expect(await t.query("messages:list")).toMatchObject([{ body: "from action" }]);
    } finally {
      await t.close();
    }
  });

  test("schema 校验与错误路径", async () => {
    const t = create();
    try {
      await expect(
        t.mutation("messages:send", { body: 123 } as never),
      ).rejects.toThrow(/expected string/);
      await expect(
        t.run((ctx) => ctx.db.insert("messages", { body: 123 })),
      ).rejects.toThrow(/expected string/);
    } finally {
      await t.close();
    }
  });

  test("每个 backend 相互隔离，close 幂等且关闭后不可用", async () => {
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

  test("onCommit 回调与 createTestRuntime 别名", async () => {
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
  });

  test("normalizeTestIdentity 补全默认 claim", () => {
    const identity = normalizeTestIdentity({ email: "x@example.com" });
    expect(identity.issuer).toBe("https://vultro-test.example");
    expect(identity.subject).toStartWith("test-user-");
    expect(identity.tokenIdentifier).toBe(
      `https://vultro-test.example|${identity.subject}`,
    );
  });
});
