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
  test("discovers the schema automatically and supports query / mutation", async () => {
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

  test("the test caller can run internal query / mutation and function references", async () => {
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

  test("t.run executes in a real transaction and rolls back on error", async () => {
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

  test("withIdentity injects the ctx.auth identity", async () => {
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
      expect(await t.query("messages:whoami")).toBeNull();
    } finally {
      await t.close();
    }
  });

  test("action can call ctx.runMutation", async () => {
    const t = create();
    try {
      await t.action("messages:sendFromAction", { body: "from action" });
      expect(await t.query("messages:list")).toMatchObject([{ body: "from action" }]);
    } finally {
      await t.close();
    }
  });

  test("schema validation and error paths", async () => {
    const t = create();
    try {
      await expect(t.mutation("messages:send", { body: 123 } as never)).rejects.toThrow(
        /expected string/,
      );
      await expect(t.run((ctx) => ctx.db.insert("messages", { body: 123 }))).rejects.toThrow(
        /expected string/,
      );
    } finally {
      await t.close();
    }
  });

  test("backends are isolated, close is idempotent, and a closed backend is unusable", async () => {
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

  test("onCommit callback and the createTestRuntime alias", async () => {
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

  test("normalizeTestIdentity fills in default claims", () => {
    const identity = normalizeTestIdentity({ email: "x@example.com" });
    expect(identity.issuer).toBe("https://vultro-test.example");
    expect(identity.subject).toStartWith("test-user-");
    expect(identity.tokenIdentifier).toBe(`https://vultro-test.example|${identity.subject}`);
  });
});
