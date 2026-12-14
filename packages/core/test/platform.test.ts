/**
 * 平台 telemetry 的单元测试。
 *
 * 验证 Engine 会把 request / execution 上下文、caller、identity、returnBytes
 * 传给注入的 VultroPlatform，并验证 action 嵌套调用会生成父子关系。
 */

import { describe, expect, test } from "bun:test";

import { action, query } from "../src/functions.ts";
import { createHttpHandler } from "../src/http.ts";
import type {
  CronRunRecord,
  ExecutionMetric,
  VultroPlatform,
} from "../src/index.ts";
import { createTestEngine, testModules, testSchema } from "./helpers.ts";

function fakePlatform(): {
  platform: VultroPlatform;
  calls: ExecutionMetric[];
  crons: CronRunRecord[];
} {
  const calls: ExecutionMetric[] = [];
  const crons: CronRunRecord[] = [];
  const platform: VultroPlatform = {
    deploymentId: "deployment:test",
    teamId: "team:test",
    projectId: "project:test",
    teamSlug: "test-team",
    projectSlug: "test-project",
    telemetry: {
      recordCall(metric) {
        calls.push(metric);
      },
      recordCron(run) {
        crons.push(run);
      },
    },
  };
  return { platform, calls, crons };
}

describe("platform telemetry", () => {
  test("records request/execution metadata and return size", async () => {
    const fake = fakePlatform();
    const { engine, close } = await createTestEngine({
      platform: fake.platform,
    });

    try {
      const value = await engine.runQuery(
        "messages:list",
        { room: "general" },
        { identity: { subject: "user_1" } },
      );
      expect(Array.isArray(value)).toBe(true);
      expect(fake.calls).toHaveLength(1);
      const call = fake.calls[0]!;
      expect(call.path).toBe("messages:list");
      expect(call.kind).toBe("query");
      expect(call.finishedAt).toBeGreaterThanOrEqual(call.at);
      expect(call.meta?.requestId).toStartWith("req_");
      expect(call.meta?.executionId).toStartWith("exec_");
      expect(call.meta?.rootExecutionId).toBe(call.meta?.executionId);
      expect(call.meta?.parentExecutionId).toBeUndefined();
      expect(call.meta?.caller).toBe("client");
      expect(call.meta?.identityType).toBe("user");
      expect(call.meta?.depth).toBe(0);
      expect(call.resources?.returnBytes).toBeGreaterThan(0);
    } finally {
      close();
    }
  });

  test("stream_function_logs exposes real request/execution IDs", async () => {
    const fake = fakePlatform();
    const { engine, close } = await createTestEngine({
      platform: fake.platform,
    });

    try {
      await engine.runQuery("messages:list", { room: "general" });
      const handler = createHttpHandler(engine);
      const response = await handler(
        new Request(
          "http://localhost/api/app_metrics/stream_function_logs?cursor=0",
        ),
        { local: true },
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        entries: Array<Record<string, unknown>>;
      };
      const call = fake.calls[0]!;
      expect(body.entries[0]?.requestId).toBe(call.meta?.requestId);
      expect(body.entries[0]?.executionId).toBe(call.meta?.executionId);
      expect(body.entries[0]?.caller).toBe("client");
      expect(body.entries[0]?.identityType).toBe("anonymous");
      expect(body.entries[0]?.returnBytes).toBe(call.resources?.returnBytes);
    } finally {
      close();
    }
  });

  test("nested action calls share requestId and set parentExecutionId", async () => {
    const fake = fakePlatform();
    const modules = {
      ...testModules(),
      demo: {
        nested: action({
          args: {},
          handler: async (ctx: any) => {
            await ctx.runQuery("messages:list", { room: "general" });
            return "ok";
          },
        }),
      },
    };
    const { engine, close } = await createTestEngine({
      platform: fake.platform,
      modules,
      schema: testSchema(),
    });

    try {
      await engine.runAction("demo:nested", {}, { caller: "cron" });
      expect(fake.calls).toHaveLength(2);
      const actionMetric = fake.calls.find((call) => call.kind === "action");
      const queryMetric = fake.calls.find((call) => call.kind === "query");
      expect(actionMetric?.kind).toBe("action");
      expect(actionMetric?.meta?.caller).toBe("cron");
      expect(actionMetric?.meta?.identityType).toBe("anonymous");
      expect(queryMetric?.kind).toBe("query");
      expect(queryMetric?.meta?.caller).toBe("nested");
      expect(queryMetric?.meta?.parentExecutionId).toBe(
        actionMetric?.meta?.executionId,
      );
      expect(queryMetric?.meta?.requestId).toBe(actionMetric?.meta?.requestId);
      expect(queryMetric?.meta?.rootExecutionId).toBe(
        actionMetric?.meta?.executionId,
      );
      expect(queryMetric?.meta?.depth).toBe(1);
    } finally {
      close();
    }
  });

  test("seeds initial environment variables on first start", async () => {
    const { engine, close } = await createTestEngine({
      initialEnvVars: [{ name: "INITIAL_FLAG", value: "enabled" }],
    });
    try {
      expect(await engine.listEnvVars()).toEqual([
        { name: "INITIAL_FLAG", value: "enabled" },
      ]);
    } finally {
      close();
    }
  });

  test("uses a monotonic clock for non-zero durations", async () => {
    const fake = fakePlatform();
    const modules = {
      ...testModules(),
      demo: {
        slow: query({
          args: {},
          handler: async () => {
            await new Promise((resolve) => setTimeout(resolve, 10));
            return "ok";
          },
        }),
      },
    };
    const { engine, close } = await createTestEngine({
      platform: fake.platform,
      modules,
      schema: testSchema(),
    });

    try {
      await engine.runQuery("demo:slow", {});
      expect(fake.calls[0]?.durationMs).toBeGreaterThanOrEqual(5);
      expect(fake.calls[0]?.resources?.cpuTimeMs).toBeGreaterThanOrEqual(5);
    } finally {
      close();
    }
  });

  test("records cron telemetry with scheduled time and caller", async () => {
    const fake = fakePlatform();
    const crons = {
      isCrons: true,
      crons: {
        tick: {
          name: "messages:send",
          args: [{ room: "cron", author: "cron", body: "tick" }],
          schedule: { type: "interval", minutes: 1 },
        },
      },
    };
    const { engine, database, close } = await createTestEngine({
      platform: fake.platform,
      crons,
    });

    try {
      await database
        .prepare("UPDATE _convex_crons SET next_run = ?")
        .bind(Date.now() - 1)
        .run();
      await engine.runDueJobs();
      expect(fake.crons).toHaveLength(1);
      expect(fake.crons[0]).toMatchObject({
        name: "tick",
        path: "messages:send",
        status: "success",
        error: null,
      });
      expect(fake.crons[0]?.scheduledAt).toBeLessThanOrEqual(
        fake.crons[0]?.startedAt ?? 0,
      );
      const call = fake.calls.find((entry) => entry.path === "messages:send");
      expect(call?.meta?.caller).toBe("cron");
      expect(call?.meta?.identityType).toBe("system");
    } finally {
      close();
    }
  });

  test("records error message on failed execution", async () => {
    const fake = fakePlatform();
    const modules = {
      ...testModules(),
      demo: {
        fail: query({
          args: {},
          handler: async () => {
            throw new Error("boom");
          },
        }),
      },
    };
    const { engine, close } = await createTestEngine({
      platform: fake.platform,
      modules,
      schema: testSchema(),
    });

    try {
      await expect(engine.runQuery("demo:fail", {})).rejects.toThrow("boom");
      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]?.status).toBe("error");
      expect(fake.calls[0]?.error).toBe("boom");
      expect(fake.calls[0]?.resources?.returnBytes).toBe(0);
    } finally {
      close();
    }
  });
});
