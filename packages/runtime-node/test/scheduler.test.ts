import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { mutation, query } from "@vultro/core";
import { createNodeRuntime, type NodeRuntime } from "../src/index.ts";

/**
 * Node 运行时的自动调度测试。
 *
 * Node 与 Bun 共用 `createSqliteRuntime` + `createTimeoutSchedulerDriver`，
 * 这里只需要确认适配层确实把驱动器传进去：调度一个 20ms 后的 mutation，
 * 不手动调用 `runDueScheduledJobs()`，等它自己执行。
 */

const schema = defineSchema({
  effects: defineTable({ label: v.string() }),
});

const modules = {
  jobs: {
    schedule: mutation({
      args: {},
      handler: async (ctx: any) =>
        await ctx.scheduler.runAfter(20, "jobs:mark", { label: "scheduled" }),
    }),
    mark: mutation({
      args: { label: v.string() },
      handler: async (ctx: any, args: { label: string }) => {
        await ctx.db.insert("effects", { label: args.label });
      },
    }),
    list: query({
      args: {},
      handler: async (ctx: any) => ctx.db.query("effects").collect(),
    }),
  },
};

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function setup(): Promise<NodeRuntime> {
  const dir = mkdtempSync(join(tmpdir(), "vultro-node-cron-"));
  const runtime = await createNodeRuntime({
    schema,
    modules,
    dataDir: dir,
  });
  cleanups.push(async () => {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return runtime;
}

async function call(
  runtime: NodeRuntime,
  kind: "mutation" | "query",
  path: string,
  args: Record<string, unknown> = {},
): Promise<unknown> {
  const response = await runtime.handle(
    new Request(`http://localhost/api/${kind}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path, args: [args], format: "convex_encoded_json" }),
    }),
  );
  const body = (await response.json()) as { status: string; value?: unknown };
  expect(body.status).toBe("success");
  return body.value;
}

describe("Node 运行时自动调度", () => {
  test("ctx.scheduler.runAfter 到点自动执行", async () => {
    const runtime = await setup();
    await call(runtime, "mutation", "jobs:schedule");

    const deadline = Date.now() + 3000;
    let effects: Array<{ label: string }> = [];
    while (Date.now() < deadline) {
      effects = (await call(runtime, "query", "jobs:list")) as Array<{
        label: string;
      }>;
      if (effects.some((effect) => effect.label === "scheduled")) break;
      await Bun.sleep(20);
    }
    expect(effects.map((effect) => effect.label)).toContain("scheduled");
  });
});
