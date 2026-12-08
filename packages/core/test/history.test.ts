import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { mutation, query } from "../src/index.ts";
import { createTestRuntime } from "./helpers.ts";

const schema = defineSchema({
  notes: defineTable({ text: v.string() }),
});

const modules = {
  notes: {
    add: mutation({
      args: { text: v.string() },
      handler: async (ctx: any, args: { text: string }) => ctx.db.insert("notes", args),
    }),
    edit: mutation({
      args: { id: v.id("notes"), text: v.string() },
      handler: async (ctx: any, args: { id: string; text: string }) =>
        ctx.db.patch(args.id, { text: args.text }),
    }),
    remove: mutation({
      args: { id: v.id("notes") },
      handler: async (ctx: any, args: { id: string }) => ctx.db.delete(args.id),
    }),
    fail: mutation({
      args: {},
      handler: async (ctx: any) => {
        ctx.db.insert("notes", { text: "rolled back" });
        throw new Error("boom");
      },
    }),
    list: query({
      args: {},
      handler: async (ctx: any) => ctx.db.query("notes").collect(),
    }),
  },
};

function setup() {
  return createTestRuntime({ schema, modules });
}

describe("document change history", () => {
  test("records the before / after of insert / update / delete", async () => {
    const { runtime, db } = setup();
    try {
      const id = (await runtime.runMutation("notes:add", { text: "first" }))
        .result as string;
      await runtime.runMutation("notes:edit", { id, text: "second" });
      await runtime.runMutation("notes:remove", { id });

      const history = runtime.store.listHistory({});
      expect(history.total).toBe(3);
      // Newest first.
      expect(history.entries.map((entry) => entry.op)).toEqual([
        "delete",
        "update",
        "insert",
      ]);
      expect(history.entries[0]).toMatchObject({
        tableName: "notes",
        docId: id,
        op: "delete",
        before: expect.objectContaining({ text: "second" }),
        after: null,
      });
      expect(history.entries[1]).toMatchObject({
        op: "update",
        before: expect.objectContaining({ text: "first" }),
        after: expect.objectContaining({ text: "second" }),
      });
      expect(history.entries[2]).toMatchObject({
        op: "insert",
        before: null,
        after: expect.objectContaining({ text: "first" }),
      });

      // A rolled-back mutation leaves no history behind.
      await expect(runtime.runMutation("notes:fail", {})).rejects.toThrow("boom");
      expect(runtime.store.countHistory()).toBe(3);
      expect(await runtime.runPublicQuery("notes:list", {})).toEqual({
        result: [],
        logLines: [],
      });
    } finally {
      db.close();
    }
  });

  test("filters by table / operation / document", async () => {
    const { runtime, db } = setup();
    try {
      const id = (await runtime.runMutation("notes:add", { text: "one" }))
        .result as string;
      await runtime.runMutation("notes:edit", { id, text: "two" });

      expect(runtime.store.listHistory({ op: "insert" }).total).toBe(1);
      expect(runtime.store.listHistory({ op: "update" }).total).toBe(1);
      expect(runtime.store.listHistory({ table: "notes" }).total).toBe(2);
      expect(runtime.store.listHistory({ table: "missing" }).total).toBe(0);
      expect(runtime.store.listHistory({ docId: id }).total).toBe(2);
      expect(runtime.store.listHistory({ limit: 1 }).entries).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});
