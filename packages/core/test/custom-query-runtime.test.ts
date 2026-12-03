import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { mutation } from "../src/index.ts";
import { createTestRuntime } from "./helpers.ts";

const schema = defineSchema({
  messages: defineTable({
    body: v.string(),
    author: v.string(),
    channel: v.string(),
    embedding: v.array(v.number()),
  })
    .searchIndex("search_body", {
      searchField: "body",
      filterFields: ["author"],
    })
    .vectorIndex("by_embedding", {
      vectorField: "embedding",
      dimensions: 2,
      filterFields: ["channel"],
    }),
});

const modules = {
  messages: {
    add: mutation({
      args: {
        body: v.string(),
        author: v.string(),
        channel: v.string(),
        embedding: v.array(v.number()),
      },
      handler: async (ctx: any, args: Record<string, unknown>) =>
        ctx.db.insert("messages", args),
    }),
  },
};

describe("Custom query search / vector / storage", () => {
  test("通过真实 Runtime 执行 search、vectorSearch 和 storage 读取", async () => {
    const { runtime, db } = createTestRuntime({ schema, modules });
    try {
      const firstId = (
        await runtime.runMutation("messages:add", {
          body: "hello alpha",
          author: "ada",
          channel: "general",
          embedding: [1, 0],
        })
      ).result as string;
      await runtime.runMutation("messages:add", {
        body: "hello beta",
        author: "bob",
        channel: "news",
        embedding: [0, 1],
      });
      await runtime.runMutation("messages:add", {
        body: "alpha gamma",
        author: "ada",
        channel: "general",
        embedding: [0.8, 0.2],
      });
      const storageId = await runtime.storage.store(
        new TextEncoder().encode("file body"),
        { contentType: "text/plain" },
      );
      const result = await runtime.runMutation(
        "_system/frontend/runCustomQuery:default",
        {
          source: `export default query({
            handler: async (ctx) => {
              const found = await ctx.db
                .query("messages")
                .withSearchIndex("search_body", (q) =>
                  q.search("body", "alpha").eq("author", "ada"),
                )
                .collect();
              const vector = await ctx.vectorSearch("messages", "by_embedding", {
                vector: [1, 0],
                limit: 2,
                filter: (q) => q.eq("channel", "general"),
              });
              const url = await ctx.storage.getUrl("${storageId}");
              const metadata = await ctx.storage.getMetadata("${storageId}");
              const bytes = await ctx.storage.get("${storageId}");
              return {
                bodies: found.map((doc) => doc.body),
                vector,
                hasUrl: typeof url === "string" && url.length > 0,
                metadata,
                text: await bytes.text(),
                size: bytes.size,
                type: bytes.type,
              };
            },
          });`,
        },
        { allowSystem: true },
      );
      const value = (result.result as { value: any }).value;
      expect(value.bodies).toHaveLength(2);
      expect(value.bodies).toEqual(
        expect.arrayContaining(["hello alpha", "alpha gamma"]),
      );
      expect(value.vector).toHaveLength(2);
      expect(value.vector[0]._id).toBe(firstId);
      expect(value.vector[0]._score).toBeGreaterThan(value.vector[1]._score);
      expect(value.hasUrl).toBe(true);
      expect(value.metadata).toMatchObject({
        size: 9,
        contentType: "text/plain",
      });
      expect(value.text).toBe("file body");
      expect(value.size).toBe(9);
      expect(value.type).toBe("text/plain");
    } finally {
      db.close();
    }
  });
});
