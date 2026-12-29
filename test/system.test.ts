/**
 * embedded dashboard 兼容层测试：系统 UDF、admin 鉴权、schema / shapes /
 * app_metrics 接口。
 */

import { describe, expect, test } from "bun:test";

import { Engine } from "../src/engine.ts";
import { mutation } from "../src/functions.ts";
import { createHttpHandler } from "../src/http.ts";
import {
  createMemoryDatabase,
  createTestEngine,
  testModules,
} from "./helpers.ts";

/** 发一个 HTTP 请求；local=true 模拟本机访问。 */
function request(
  path: string,
  body: unknown,
  options: { adminKey?: string; local?: boolean } = {},
): Request {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (options.adminKey) headers.authorization = `Convex ${options.adminKey}`;
  return new Request(`http://localhost${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe("embedded dashboard compatibility", () => {
  test("环境变量持久化并注入 process.env", async () => {
    const database = createMemoryDatabase();
    const name = "VULTRO_TEST_ENV_VAR";
    delete process.env[name];
    const first = await createTestEngine({ database });
    try {
      await first.engine.runMutation(
        "_system/frontend/listEnvironmentVariables:set",
        { variables: [{ name, value: "hello" }] },
        { allowInternal: true },
      );
      const listed = (await first.engine.runQuery(
        "_system/frontend/listEnvironmentVariables:default",
        {},
        { allowInternal: true },
      )) as Array<{ name: string; value: string }>;
      expect(listed).toEqual([{ name, value: "hello" }]);
      expect(process.env[name]).toBe("hello");
    } finally {
      first.close();
    }
    // close 会恢复 process.env；新引擎从同一个数据库加载变量。
    expect(process.env[name]).toBeUndefined();
    const second = await createTestEngine({ database });
    try {
      const listed = (await second.engine.runQuery(
        "_system/frontend/listEnvironmentVariables:default",
        {},
        { allowInternal: true },
      )) as Array<{ name: string; value: string }>;
      expect(listed).toEqual([{ name, value: "hello" }]);
      expect(process.env[name]).toBe("hello");

      await second.engine.runMutation(
        "_system/frontend/listEnvironmentVariables:set",
        { variables: [] },
        { allowInternal: true },
      );
      expect(process.env[name]).toBeUndefined();
    } finally {
      second.close();
      void database.dispose();
    }
  });

  test("调度任务与 cron 列表可以被 dashboard 读取和取消", async () => {
    const modules = testModules();
    modules.messages = {
      ...modules.messages,
      scheduleLater: mutation({
        args: {},
        handler: async (ctx: any) =>
          ctx.scheduler.runAfter(60_000, "messages:send", {
            room: "later",
            author: "a",
            body: "b",
          }),
      }),
    };
    const crons = {
      isCrons: true,
      crons: {
        清理消息: {
          name: "messages:send",
          args: [{ room: "cron", author: "cron", body: "tick" }],
          schedule: { type: "interval", minutes: 5 },
        },
      },
    };
    const { engine, database, close } = await createTestEngine({
      modules,
      crons,
    });
    try {
      await engine.runMutation("messages:scheduleLater", {});
      const jobs = (await engine.runQuery(
        "_system/frontend/paginatedScheduledJobs:default",
        { paginationOpts: { numItems: 10, cursor: "0" } },
        { allowInternal: true },
      )) as {
        page: Array<{
          udfPath: string;
          nextTs: number;
          state: { type: string };
        }>;
      };
      expect(jobs.page).toHaveLength(1);
      expect(jobs.page[0]?.udfPath).toBe("messages:send");
      expect(jobs.page[0]?.state.type).toBe("pending");
      expect((jobs.page[0]?.nextTs ?? 0) / 1_000_000).toBeGreaterThan(
        Date.now(),
      );

      const { value: cancelled } = (await engine.runMutation(
        "_system/frontend/scheduler:cancelAll",
        {},
        { allowInternal: true },
      )) as { value: { cancelled: number } };
      expect(cancelled.cancelled).toBe(1);
      const after = (await engine.runQuery(
        "_system/frontend/paginatedScheduledJobs:default",
        { paginationOpts: { numItems: 10, cursor: "0" } },
        { allowInternal: true },
      )) as { page: unknown[] };
      expect(after.page).toHaveLength(0);

      const listed = (await engine.runQuery(
        "_system/frontend/listCronJobs:default",
        {},
        { allowInternal: true },
      )) as Array<{
        name: string;
        udfPath: string;
        nextTs: number;
        cronSpec: { cronSchedule: unknown };
      }>;
      expect(listed).toHaveLength(1);
      expect(listed[0]?.name).toBe("清理消息");
      expect(listed[0]?.udfPath).toBe("messages:send");
      expect(listed[0]?.cronSpec.cronSchedule).toEqual({
        type: "interval",
        minutes: 5,
      });
      expect((listed[0]?.nextTs ?? 0) / 1_000_000).toBeGreaterThan(Date.now());

      // 把 cron 拨到过去，跑一次并确认运行记录可被 dashboard 读取。
      await database
        .prepare("UPDATE _convex_crons SET next_run = ?")
        .bind(Date.now() - 1)
        .run();
      await engine.runDueJobs();
      const runs = (await engine.runQuery(
        "_system/frontend/listCronJobRuns:default",
        {},
        { allowInternal: true },
      )) as Array<{
        name: string;
        udfPath: string;
        status: string;
        startedTs: number;
      }>;
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        name: "清理消息",
        udfPath: "messages:send",
        status: "success",
      });
      expect((runs[0]?.startedTs ?? 0) / 1_000_000).toBeGreaterThan(0);
    } finally {
      close();
    }
  });

  test("本机请求可以访问系统 UDF，未鉴权的远程请求被拒", async () => {
    const { engine, close } = await createTestEngine();
    try {
      const handler = createHttpHandler(engine);
      const body = { path: "_system/frontend/getVersion:default", args: [{}] };

      const remote = await handler(request("/api/query", body));
      expect(remote.status).toBe(403);

      const local = await handler(request("/api/query", body), { local: true });
      expect(local.status).toBe(200);
      expect(((await local.json()) as { value: string }).value).toBe("1.49.0");
    } finally {
      close();
    }
  });

  test("模块列表 / schema / 数据分页", async () => {
    const { engine, close } = await createTestEngine();
    try {
      const handler = createHttpHandler(engine);
      await engine.runMutation("messages:send", {
        room: "r",
        author: "a",
        body: "hello",
      });

      const modules = await handler(
        request("/api/query", {
          path: "_system/frontend/modules:listForAllComponents",
          args: [{}],
        }),
        { local: true },
      ).then((response) => response.json() as Promise<{ value: unknown }>);
      expect(JSON.stringify(modules.value)).toContain("messages.js");

      const jsonSchemas = await handler(
        request("/api/json_schemas", undefined),
        {
          local: true,
        },
      ).then((response) => response.json() as Promise<Record<string, unknown>>);
      expect(Object.keys(jsonSchemas)).toContain("messages");

      const shapes = await handler(request("/api/shapes2", undefined), {
        local: true,
      }).then(
        (response) => response.json() as Promise<Record<string, unknown>>,
      );
      expect(JSON.stringify(shapes)).toContain("_creationTime");

      const page = await engine.runQuery(
        "_system/frontend/paginatedTableDocuments:default",
        { table: "messages", paginationOpts: { numItems: 10, cursor: "0" } },
        { allowInternal: true },
      );
      expect((page as { isDone: boolean }).isDone).toBe(true);
      expect((page as { page: unknown[] }).page).toHaveLength(1);
    } finally {
      close();
    }
  });

  test("配置 adminToken 后必须带 Authorization: Convex <token>", async () => {
    const { engine, close } = await createTestEngine({ adminToken: "secret" });
    try {
      const handler = createHttpHandler(engine);
      const body = { path: "_system/frontend/getVersion:default", args: [{}] };

      // 配置 token 后本机也不再默认信任。
      const local = await handler(request("/api/query", body), { local: true });
      expect(local.status).toBe(403);

      const authorized = await handler(
        request("/api/query", body, { adminKey: "secret" }),
      );
      expect(authorized.status).toBe(200);
    } finally {
      close();
    }
  });

  test("app_metrics 的 latency_percentiles 至少返回一个分位数 key", async () => {
    const { engine, close } = await createTestEngine();
    try {
      const handler = createHttpHandler(engine);
      const response = await handler(
        request(
          "/api/app_metrics/latency_percentiles?window=%7B%22num_buckets%22%3A2%7D&percentiles=%5B50%2C99%5D",
          undefined,
        ),
        { local: true },
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as Array<[number, unknown[]]>;
      expect(body.map(([p]) => p)).toEqual([50, 99]);
      expect(body[0]?.[1]).toHaveLength(2);
    } finally {
      close();
    }
  });

  test("系统 mutation 可以增删改文档", async () => {
    const { engine, close } = await createTestEngine();
    try {
      const added = await engine.runMutation(
        "_system/frontend/addDocument:default",
        {
          table: "messages",
          documents: [{ room: "sys", author: "d", body: "dashboard", at: 1 }],
        },
        { allowInternal: true },
      );
      expect((added.value as { success: boolean }).success).toBe(true);

      const docs = (await engine.runQuery("messages:all", {})) as Array<{
        _id: string;
        body: string;
      }>;
      expect(docs[0]?.body).toBe("dashboard");

      await engine.runMutation(
        "_system/frontend/patchDocumentsFields:default",
        { ids: [docs[0]!._id], fields: { body: "patched" } },
        { allowInternal: true },
      );
      const patched = (await engine.runQuery("messages:all", {})) as Array<{
        body: string;
      }>;
      expect(patched[0]?.body).toBe("patched");

      await engine.runMutation(
        "_system/frontend/deleteDocuments:default",
        { toDelete: [{ id: docs[0]!._id }] },
        { allowInternal: true },
      );
      expect(await engine.runQuery("messages:count", {})).toBe(0);
    } finally {
      close();
    }
  });
});
