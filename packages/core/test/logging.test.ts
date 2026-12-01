import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { action, createHttpApi, mutation, query } from "../src/index.ts";
import { createTestRuntime } from "./helpers.ts";

const schema = defineSchema({
  notes: defineTable({ text: v.string() }),
});

const modules = {
  notes: {
    add: mutation({
      args: { text: v.string() },
      handler: async (ctx: any, args: { text: string }) => {
        console.log("adding", args.text, { attempt: 1 });
        const id = await ctx.db.insert("notes", { text: args.text });
        console.warn("inserted", id);
        return id;
      },
    }),
    list: query({
      args: {},
      handler: async (ctx: any) => {
        console.info("listing notes");
        return ctx.db.query("notes").collect();
      },
    }),
    fail: query({
      args: {},
      handler: async () => {
        console.error("before failure");
        throw new Error("boom");
      },
    }),
  },
  actions: {
    ping: action({
      args: {},
      handler: async () => {
        console.debug("action debug");
        return "pong";
      },
    }),
  },
};

function setup() {
  return createTestRuntime({ schema, modules });
}

describe("函数 console 日志与 usage", () => {
  test("query / mutation / action 的 console 输出进入 logLines 和执行日志", async () => {
    const { runtime, db } = setup();
    try {
      const added = await runtime.runPublicMutation("notes:add", { text: "hello" });
      expect(added.logLines).toEqual([
        "[LOG] adding hello {\"attempt\":1}",
        expect.stringMatching(/^\[WARN\] inserted /),
      ]);

      const listed = await runtime.runPublicQuery("notes:list", {});
      expect(listed.logLines).toEqual(["[INFO] listing notes"]);

      const pinged = await runtime.runPublicAction("actions:ping", {});
      expect(pinged.logLines).toEqual(["[DEBUG] action debug"]);

      const logs = runtime.getAllExecutionLogs(10);
      expect(logs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: "notes:add",
            status: "success",
            logLines: expect.arrayContaining([
              expect.objectContaining({
                level: "LOG",
                messages: ["adding", "hello", "{\"attempt\":1}"],
              }),
              expect.objectContaining({ level: "WARN" }),
            ]),
          }),
          expect.objectContaining({
            path: "actions:ping",
            logLines: [expect.objectContaining({ level: "DEBUG" })],
          }),
        ]),
      );
    } finally {
      db.close();
    }
  });

  test("usageStats 汇总调用次数、错误、耗时和读写文档数", async () => {
    const { runtime, db } = setup();
    try {
      await runtime.runPublicMutation("notes:add", { text: "one" });
      await runtime.runPublicMutation("notes:add", { text: "two" });
      await runtime.runPublicQuery("notes:list", {});
      await expect(runtime.runPublicQuery("notes:fail", {})).rejects.toThrow("boom");

      const usage = runtime.usageStats(50);
      expect(usage.totals.invocations).toBe(4);
      expect(usage.totals.errors).toBe(1);
      expect(usage.totals.logLines).toBeGreaterThanOrEqual(4);
      expect(usage.totals.databaseWriteDocuments).toBeGreaterThanOrEqual(2);
      expect(usage.totals.databaseReadDocuments).toBeGreaterThanOrEqual(2);

      const addBucket = usage.functions.find((entry) => entry.path === "notes:add");
      expect(addBucket).toMatchObject({ invocations: 2, errors: 0 });
      const failBucket = usage.functions.find((entry) => entry.path === "notes:fail");
      expect(failBucket).toMatchObject({ invocations: 1, errors: 1 });
    } finally {
      db.close();
    }
  });

  test("抛错前的日志仍会写入执行日志，进度日志可被 dashboard 读取", async () => {
    const { runtime, db } = setup();
    try {
      await expect(runtime.runPublicQuery("notes:fail", {})).rejects.toThrow("boom");
      const failed = runtime.getAllExecutionLogs(5).find((entry) => entry.path === "notes:fail");
      expect(failed).toMatchObject({
        status: "error",
        logLines: [expect.objectContaining({ level: "ERROR", messages: ["before failure"] })],
      });

      await runtime.runPublicMutation("notes:add", { text: "streamed" });
      const api = createHttpApi(runtime, { adminToken: "secret" });
      const response = await api(
        new Request("http://localhost/api/app_metrics/stream_function_logs?cursor=0", {
          headers: { authorization: "Convex secret" },
        }),
      );
      const body = (await response.json()) as {
        entries: Array<{
          identifier: string;
          logLines: Array<{ level: string; messages: string[] }>;
          usageStats: { databaseWriteDocuments: number };
          arguments: string[];
        }>;
      };
      const entry = body.entries.find((item) => item.identifier === "notes:add");
      expect(entry).toMatchObject({
        logLines: expect.arrayContaining([
          expect.objectContaining({ level: "LOG", messages: ["adding", "streamed", "{\"attempt\":1}"] }),
        ]),
        usageStats: { databaseWriteDocuments: 1 },
      });
      expect(entry?.arguments[0]).toContain("streamed");
    } finally {
      db.close();
    }
  });
});

describe("usage 接口", () => {
  test("/api/usage 需要 admin key，/_dashboard/api/usage 本机可读", async () => {
    const { runtime, db } = setup();
    try {
      await runtime.runPublicMutation("notes:add", { text: "usage" });
      const api = createHttpApi(runtime, { adminToken: "secret" });

      const unauthorized = await api(new Request("http://localhost/api/usage"));
      expect(unauthorized.status).toBe(403);

      const authorized = await api(
        new Request("http://localhost/api/usage", {
          headers: { authorization: "Convex secret" },
        }),
      );
      const body = (await authorized.json()) as {
        ok: boolean;
        totals: { invocations: number; logLines: number };
        functions: Array<{ path: string; invocations: number }>;
      };
      expect(body.ok).toBe(true);
      expect(body.totals.invocations).toBe(1);
      expect(body.totals.logLines).toBeGreaterThanOrEqual(2);
      expect(body.functions[0]).toMatchObject({ path: "notes:add", invocations: 1 });

      const dashboardApi = createHttpApi(runtime);
      const dashboardUsage = await dashboardApi(
        new Request("http://localhost/_dashboard/api/usage"),
      );
      expect(dashboardUsage.status).toBe(200);
      expect(await dashboardUsage.json()).toMatchObject({
        ok: true,
        totals: { invocations: 1 },
      });
    } finally {
      db.close();
    }
  });
});
