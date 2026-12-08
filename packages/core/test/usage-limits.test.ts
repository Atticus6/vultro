import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { createHttpApi, mutation, query } from "../src/index.ts";
import { Runtime } from "../src/runtime.ts";
import { createTestRuntime } from "./helpers.ts";
import { sqliteStore } from "../../docstore-sqlite/src/index.ts";
import "../../docstore-sqlite/src/runtime.ts";

const schema = defineSchema({
  notes: defineTable({ text: v.string() }),
});
const modules = {
  notes: {
    add: mutation({
      args: { text: v.string() },
      handler: async (ctx: any, args: { text: string }) => ctx.db.insert("notes", args),
    }),
    list: query({
      args: {},
      handler: async (ctx: any) => ctx.db.query("notes").collect(),
    }),
  },
};

const auth = { authorization: "Convex secret" };
const config = {
  metric: "functionCalls",
  window: "day",
  limitType: "warning",
  limit: 10,
  enabled: true,
};

describe("self-hosted usage limits", () => {
  test("create / list / update / delete persist real limits", async () => {
    const { runtime, db } = createTestRuntime({ schema, modules });
    try {
      const api = createHttpApi(runtime, { adminToken: "secret" });
      const created = await api(
        new Request("http://localhost/create_usage_limit", {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify(config),
        }),
      );
      const limit = (await created.json()) as { id: string; metric: string };
      expect(limit.metric).toBe("functionCalls");

      const listed = (await (
        await api(new Request("http://localhost/list_usage_limits", { headers: auth }))
      ).json()) as { usageLimits: Array<{ id: string; limit: number }> };
      expect(listed.usageLimits).toEqual([
        expect.objectContaining({ id: limit.id, limit: 10 }),
      ]);

      await api(
        new Request(`http://localhost/update_usage_limit/${limit.id}`, {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({ ...config, limit: 99 }),
        }),
      );
      const updated = (await (
        await api(new Request("http://localhost/list_usage_limits", { headers: auth }))
      ).json()) as { usageLimits: Array<{ limit: number }> };
      expect(updated.usageLimits[0]!.limit).toBe(99);

      await api(
        new Request(`http://localhost/delete_usage_limit/${limit.id}`, {
          method: "POST",
          headers: auth,
        }),
      );
      const empty = (await (
        await api(new Request("http://localhost/list_usage_limits", { headers: auth }))
      ).json()) as { usageLimits: unknown[] };
      expect(empty.usageLimits).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("execution logs and disable limits still apply after a restart", async () => {
    const { runtime, db, sql } = createTestRuntime({ schema, modules });
    try {
      await runtime.runPublicQuery("notes:list", {});
      const api = createHttpApi(runtime, { adminToken: "secret" });
      const created = await api(
        new Request("http://localhost/create_usage_limit", {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({
            metric: "functionCalls",
            window: "day",
            limitType: "disable",
            limit: 1,
            enabled: true,
          }),
        }),
      );
      expect(created.status).toBe(200);
      await runtime.flushExecutionLogs();

      // Simulate a DO restart: the new Runtime restores execution logs and limits from
      // the same SQLite.
      const restarted = new Runtime({ sql, schema, modules, docStore: sqliteStore() });
      // A DO awaits loadBackends() at startup; the test simulates that step
      // explicitly.
      await restarted.loadBackends();
      await expect(
        restarted.runPublicMutation("notes:add", { text: "blocked" }),
      ).rejects.toThrow(/usage limit exceeded/i);
    } finally {
      db.close();
    }
  });

  test("get_current_usage aggregates execution logs and a disable limit blocks mutations", async () => {
    const { runtime, db } = createTestRuntime({ schema, modules });
    try {
      await runtime.runPublicQuery("notes:list", {});
      const api = createHttpApi(runtime, { adminToken: "secret" });
      const usage = (await (
        await api(new Request("http://localhost/get_current_usage", { headers: auth }))
      ).json()) as {
        metrics: Record<
          string,
          { usage: { current_day: number; current_month: number } }
        >;
        seedStatus: string;
      };
      expect(usage.seedStatus).toBe("complete");
      expect(usage.metrics.functionCalls!.usage.current_day).toBeGreaterThanOrEqual(1);

      await api(
        new Request("http://localhost/create_usage_limit", {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({ ...config, limit: 0, limitType: "disable" }),
        }),
      );
      await expect(
        runtime.runPublicMutation("notes:add", { text: "blocked" }),
      ).rejects.toThrow("Deployment usage limit exceeded");
    } finally {
      db.close();
    }
  });

  test("dynamic createTable can create tables outside the schema", async () => {
    const { runtime, db } = createTestRuntime({ schema, modules });
    try {
      await runtime.createTable("dynamic_things");
      expect(runtime.schema.tables.has("dynamic_things")).toBe(true);
      await runtime.insertDocument("dynamic_things", { value: "dynamic" });
      expect((await runtime.listDocuments("dynamic_things")).docs).toEqual([
        expect.objectContaining({ value: "dynamic" }),
      ]);
    } finally {
      db.close();
    }
  });
});
