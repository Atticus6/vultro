import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cronJobs,
  defineSchema,
  defineTable,
  makeFunctionReference,
} from "convex/server";
import { v } from "convex/values";
import { mutation, query } from "@vultro/core";
import { createBunRuntime, type BunRuntime } from "../src/index.ts";

/**
 * Bun 运行时的自动调度测试。
 *
 * 之前的实现只把 `_vultro_scheduled_jobs` / `_vultro_crons` 落库，没有
 * 平台驱动器，测试也只能手动调用 `runDueScheduledJobs()`。现在
 * `createBunRuntime` 显式注入 `createTimeoutSchedulerDriver`，这里验证：
 * 1. `ctx.scheduler.runAfter` 到点自动执行；
 * 2. `convex/crons.ts` 的 interval cron 到点自动执行。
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

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "vultro-bun-cron-"));
}

async function setup(extraModules: Record<string, unknown> = {}) {
  const dir = tempDir();
  const runtime = await createBunRuntime({
    schema,
    modules: { ...modules, ...extraModules },
    dataDir: dir,
  });
  cleanups.push(async () => {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return runtime;
}

async function call(
  runtime: BunRuntime,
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

/** 轮询直到 predicate 为真；超时抛出日志方便排查。 */
async function waitFor(
  runtime: BunRuntime,
  predicate: (effects: Array<{ label: string }>) => boolean,
  label: string,
  timeoutMs = 3000,
): Promise<Array<{ label: string }>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const effects = (await call(runtime, "query", "jobs:list")) as Array<{
      label: string;
    }>;
    if (predicate(effects)) return effects;
    await Bun.sleep(20);
  }
  throw new Error(`等待 ${label} 超时`);
}

describe("Bun 运行时自动调度", () => {
  test("ctx.scheduler.runAfter 到点自动执行", async () => {
    const runtime = await setup();
    await call(runtime, "mutation", "jobs:schedule");
    const effects = await waitFor(
      runtime,
      (list) => list.some((effect) => effect.label === "scheduled"),
      "scheduled job",
    );
    expect(effects.map((effect) => effect.label)).toContain("scheduled");
  });

  test("convex/crons.ts 的 interval 到点自动执行", async () => {
    const crons = cronJobs();
    crons.interval(
      "auto interval",
      { seconds: 1 },
      makeFunctionReference<"mutation">("jobs:mark"),
      { label: "cron" },
    );
    const runtime = await setup({ crons });
    expect(runtime.runtime.listCrons()).toHaveLength(1);

    const effects = await waitFor(
      runtime,
      (list) => list.some((effect) => effect.label === "cron"),
      "cron job",
      4000,
    );
    expect(effects.map((effect) => effect.label)).toContain("cron");
  });
});
