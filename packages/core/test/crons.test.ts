import { describe, expect, test } from "bun:test";
import {
  cronJobs,
  defineSchema,
  defineTable,
  makeFunctionReference,
} from "convex/server";
import { v } from "convex/values";
import { DashboardService, computeNextRun, mutation, query } from "../src/index.ts";
import { createTestRuntime } from "./helpers.ts";

const schema = defineSchema({
  effects: defineTable({ label: v.string() }),
});

const modules = {
  notes: {
    apply: mutation({
      args: { text: v.string() },
      handler: async (ctx: any, args: { text: string }) =>
        ctx.db.insert("effects", { label: args.text }),
    }),
    list: query({
      args: {},
      handler: async (ctx: any) => ctx.db.query("effects").collect(),
    }),
  },
};

function makeCrons() {
  const crons = cronJobs();
  crons.interval(
    "apply interval",
    { seconds: 60 },
    makeFunctionReference<"mutation">("notes:apply"),
    { text: "from cron" },
  );
  return crons;
}

describe("cron 表达式 / 下一次执行时间", () => {
  const base = Date.UTC(2026, 0, 1, 10, 30, 0);

  test("interval / hourly / daily", () => {
    expect(computeNextRun({ type: "interval", seconds: 30 }, base)).toBe(base + 30_000);
    expect(computeNextRun({ type: "hourly", minuteUTC: 0 }, base)).toBe(
      Date.UTC(2026, 0, 1, 11, 0, 0),
    );
    const daily = computeNextRun({ type: "daily", hourUTC: 9, minuteUTC: 15 }, base);
    expect(new Date(daily).toISOString()).toBe("2026-01-02T09:15:00.000Z");
  });

  test("weekly / monthly", () => {
    // 2026-01-01 是周四，下一次周一 08:00。
    expect(new Date(computeNextRun(
      { type: "weekly", dayOfWeek: "monday", hourUTC: 8, minuteUTC: 0 },
      base,
    )).toISOString()).toBe("2026-01-05T08:00:00.000Z");

    expect(new Date(computeNextRun(
      { type: "monthly", day: 15, hourUTC: 0, minuteUTC: 0 },
      base,
    )).toISOString()).toBe("2026-01-15T00:00:00.000Z");

    // 2 月没有 31 日，会跳到 3 月 31 日。
    expect(new Date(computeNextRun(
      { type: "monthly", day: 31, hourUTC: 0, minuteUTC: 0 },
      Date.UTC(2026, 1, 1),
    )).toISOString()).toBe("2026-03-31T00:00:00.000Z");
  });

  test("5 段 cron 表达式", () => {
    expect(new Date(computeNextRun(
      { type: "cron", cron: "*/5 * * * *" },
      base,
    )).toISOString()).toBe("2026-01-01T10:35:00.000Z");

    expect(new Date(computeNextRun(
      { type: "cron", cron: "30 9 * * 1-5" },
      base,
    )).toISOString()).toBe("2026-01-02T09:30:00.000Z");

    expect(() => computeNextRun({ type: "cron", cron: "bad" }, base)).toThrow(
      "5 fields",
    );
  });
});

describe("cron 任务运行时", () => {
  test("启动时同步 crons.ts，到点执行并推进下一次", async () => {
    const context = createTestRuntime({ schema, modules: { ...modules, crons: makeCrons() } });
    try {
      const crons = context.runtime.listCrons();
      expect(crons).toHaveLength(1);
      expect(crons[0]).toMatchObject({
        name: "apply interval",
        path: "notes:apply",
        args: { text: "from cron" },
        schedule: { type: "interval", seconds: 60 },
      });

      const runAt = (crons[0]?.nextRun ?? 0) + 1;
      const result = await context.runtime.runDueScheduledJobs(runAt);
      expect(result.executedCrons).toBe(1);

      const effects = await context.runtime.runPublicQuery("notes:list", {});
      expect(effects.result).toEqual([expect.objectContaining({ label: "from cron" })]);

      const after = context.runtime.listCrons()[0];
      expect(after?.lastRun).toBeGreaterThan(0);
      expect(after?.nextRun).toBeGreaterThan(runAt);
    } finally {
      context.db.close();
    }
  });

  test("代码里删除 cron 后会同步删除旧任务", async () => {
    const context = createTestRuntime({ schema, modules: { ...modules, crons: makeCrons() } });
    try {
      expect(context.runtime.listCrons()).toHaveLength(1);
      context.runtime.crons.sync([]);
      expect(context.runtime.listCrons()).toHaveLength(0);
    } finally {
      context.db.close();
    }
  });

  test("dashboard schedules 同时返回 cron", async () => {
    const context = createTestRuntime({ schema, modules: { ...modules, crons: makeCrons() } });
    const dashboard = new DashboardService(context.runtime);
    try {
      const response = await dashboard.handle(
        new Request("http://localhost/_dashboard/api/schedules"),
      );
      const body = (await response.json()) as { crons: Array<{ name: string }> };
      expect(body.crons).toHaveLength(1);
      expect(body.crons[0]?.name).toBe("apply interval");
    } finally {
      context.db.close();
    }
  });
});
