import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { mutation, query } from "@vultro/core";
import { createNodeRuntime, type NodeRuntime } from "../src/index.ts";

/**
 * Automatic scheduling tests for the Node runtime.
 *
 * Node shares `createSqliteRuntime` + `createTimeoutSchedulerDriver` with Bun, so this
 * only has to confirm that the adapter really passes the driver in: schedule a mutation
 * 20ms out, never call `runDueScheduledJobs()` manually, and let it run on its own.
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

describe("Node runtime automatic scheduling", () => {
  test("ctx.scheduler.runAfter runs automatically when due", async () => {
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
