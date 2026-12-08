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
 * Automatic scheduling tests for the Bun runtime.
 *
 * The previous implementation only persisted `_vultro_scheduled_jobs` / `_vultro_crons`
 * without a platform driver, so tests had to call `runDueScheduledJobs()` manually.
 * `createBunRuntime` now injects `createTimeoutSchedulerDriver` explicitly, and these
 * tests verify:
 * 1. `ctx.scheduler.runAfter` runs automatically when due;
 * 2. an interval cron from `convex/crons.ts` runs automatically when due.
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

/** Polls until predicate is true; a timeout throws the collected log for debugging. */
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
  throw new Error(`Timed out waiting for ${label}`);
}

describe("Bun runtime automatic scheduling", () => {
  test("ctx.scheduler.runAfter runs automatically when due", async () => {
    const runtime = await setup();
    await call(runtime, "mutation", "jobs:schedule");
    const effects = await waitFor(
      runtime,
      (list) => list.some((effect) => effect.label === "scheduled"),
      "scheduled job",
    );
    expect(effects.map((effect) => effect.label)).toContain("scheduled");
  });

  test("an interval from convex/crons.ts runs automatically when due", async () => {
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
