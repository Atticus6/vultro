/**
 * 运行时校验 / HTTP actions / crons + 持久化定时任务。
 */

import { describe, expect, test } from "bun:test";

import { anyApi, componentsGeneric, cronJobs, httpRouter } from "convex/server";
import { v } from "convex/values";

import { computeNextRun, parseCron, readCronSpecs } from "../src/crons.ts";
import {
  action,
  httpAction,
  internalQuery,
  mutation,
  query,
} from "../src/functions.ts";
import { createHttpHandler } from "../src/http.ts";
import { defineSchema, defineTable } from "../src/schema.ts";
import {
  ArgumentValidationError,
  ReturnsValidationError,
} from "../src/validation.ts";
import {
  createMemoryDatabase,
  createTestEngine,
  testModules,
} from "./helpers.ts";

function request(
  path: string,
  options: { method?: string; body?: string } = {},
): Request {
  return new Request(`http://localhost${path}`, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    ...(options.body === undefined ? {} : { body: options.body }),
  });
}

describe("runtime validator", () => {
  const modules = {
    demo: {
      echo: query({
        args: { text: v.string() },
        returns: v.string(),
        handler: (_ctx: unknown, args: { text: string }) => args.text,
      }),
      badReturn: query({
        args: {},
        returns: v.string(),
        handler: () => 42 as never,
      }),
      loose: query({
        handler: (_ctx: unknown, args: unknown) => args,
      }),
      goodObjectReturn: query({
        args: {},
        returns: { count: v.number() },
        handler: () => ({ count: 1 }),
      }),
      badObjectReturn: query({
        args: {},
        returns: { count: v.number() },
        handler: () => ({ count: "1" }) as never,
      }),
      send: mutation({
        args: { body: v.string() },
        handler: async (ctx: any, args: { body: string }) =>
          ctx.db.insert("messages", {
            room: "r",
            author: "a",
            body: args.body,
            at: 1,
          }),
      }),
    },
  };

  test("合法参数通过；类型错误 / 多余字段被拒绝", async () => {
    const { engine, close } = await createTestEngine({ modules });
    try {
      expect(await engine.runQuery("demo:echo", { text: "hi" })).toBe("hi");

      await expect(
        engine.runQuery("demo:echo", { text: 1 as never }),
      ).rejects.toBeInstanceOf(ArgumentValidationError);

      await expect(
        engine.runQuery("demo:echo", { text: "hi", extra: true } as never),
      ).rejects.toThrow(/unexpected field `extra`/);

      await expect(
        engine.runMutation("demo:send", { body: 1 as never }),
      ).rejects.toBeInstanceOf(ArgumentValidationError);
    } finally {
      close();
    }
  });

  test("未声明 args 时接受额外字段（与 Convex v.any() 一致）", async () => {
    const { engine, close } = await createTestEngine({ modules });
    try {
      expect(await engine.runQuery("demo:loose", { text: "hello" })).toEqual({
        text: "hello",
      });
    } finally {
      close();
    }
  });

  test("returns 属性对象会归一化并校验", async () => {
    const { engine, close } = await createTestEngine({ modules });
    try {
      expect(await engine.runQuery("demo:goodObjectReturn", {})).toEqual({
        count: 1,
      });
      await expect(
        engine.runQuery("demo:badObjectReturn", {}),
      ).rejects.toBeInstanceOf(ReturnsValidationError);
    } finally {
      close();
    }
  });

  test("返回值不符合 returns 时报 ReturnsValidationError", async () => {
    const { engine, close } = await createTestEngine({ modules });
    try {
      await expect(
        engine.runQuery("demo:badReturn", {}),
      ).rejects.toBeInstanceOf(ReturnsValidationError);
    } finally {
      close();
    }
  });
});

describe("http actions", () => {
  function createRouter() {
    const router = httpRouter();
    router.route({
      path: "/hello",
      method: "GET",
      handler: httpAction(async (_ctx, req) => {
        const name = new URL(req.url).searchParams.get("name") ?? "";
        return new Response(`hello ${name}`, { status: 201 });
      }),
    });
    router.route({
      pathPrefix: "/hook/",
      method: "POST",
      handler: httpAction(async (_ctx, req) =>
        Response.json({ ok: true, body: await req.text() }),
      ),
    });
    router.route({
      path: "/empty",
      method: "GET",
      handler: httpAction(async () => new Response(null, { status: 204 })),
    });
    return router;
  }

  test("通过 /_http 前缀与直接路径都能命中", async () => {
    const { engine, close } = await createTestEngine({
      httpRouters: [createRouter()],
    });
    try {
      const handler = createHttpHandler(engine);

      const prefixed = await handler(request("/_http/hello?name=flat"));
      expect(prefixed.status).toBe(201);
      expect(await prefixed.text()).toBe("hello flat");

      const direct = await handler(request("/hello?name=direct"));
      expect(direct.status).toBe(201);
      expect(await direct.text()).toBe("hello direct");

      const hook = await handler(
        request("/_http/hook/message", { body: "payload" }),
      );
      expect(hook.status).toBe(200);
      expect(await hook.json()).toEqual({ ok: true, body: "payload" });

      // 204 / 205 / 304 不允许携带 body，复制响应时不能把 body 传进去。
      const empty = await handler(request("/_http/empty"));
      expect(empty.status).toBe(204);
      expect(empty.headers.get("access-control-allow-origin")).toBe("*");

      const missing = await handler(request("/_http/nope"));
      expect(missing.status).toBe(404);
    } finally {
      close();
    }
  });

  test("prefix 下走 /<prefix>/_http/<path>；HEAD 丢弃 body", async () => {
    const { engine, close } = await createTestEngine({
      prefix: "/convex",
      httpRouters: [createRouter()],
    });
    try {
      const handler = createHttpHandler(engine);

      const prefixed = await handler(request("/convex/_http/hello"));
      expect(prefixed.status).toBe(201);
      expect(await prefixed.text()).toBe("hello ");

      const head = await handler(
        request("/convex/_http/hello", { method: "HEAD" }),
      );
      expect(head.status).toBe(201);
      expect(await head.text()).toBe("");

      const unprefixed = await handler(request("/_http/hello"));
      expect(unprefixed.status).toBe(404);
    } finally {
      close();
    }
  });
});

describe("crons", () => {
  test("读取 cronJobs() 的形状并计算下次执行时间", () => {
    const crons = {
      isCrons: true,
      crons: {
        清理消息: {
          name: "messages:clear",
          args: [{}],
          schedule: { type: "interval", minutes: 5 },
        },
        每日统计: {
          name: "stats:daily",
          args: [{ day: 1 }],
          schedule: { type: "daily", hourUTC: 2, minuteUTC: 30 },
        },
      },
    };

    const specs = readCronSpecs(crons);
    expect(specs.map((spec) => spec.identifier)).toEqual([
      "清理消息",
      "每日统计",
    ]);
    expect(specs[0]?.path).toBe("messages:clear");

    const now = Date.UTC(2026, 0, 1, 2, 0);
    expect(computeNextRun({ type: "interval", minutes: 5 }, now)).toBe(
      now + 5 * 60 * 1000,
    );
    expect(
      computeNextRun({ type: "daily", hourUTC: 2, minuteUTC: 30 }, now),
    ).toBe(Date.UTC(2026, 0, 1, 2, 30));
    expect(parseCron("15 7 * * *").hours.has(7)).toBe(true);
    expect(computeNextRun({ type: "cron", cron: "15 7 * * *" }, now)).toBe(
      Date.UTC(2026, 0, 1, 7, 15),
    );
  });

  test("cronJobs() 只接受根应用函数引用，组件引用按官方行为被拒绝", () => {
    const crons = cronJobs();
    crons.interval(
      "every-minute-write",
      { seconds: 30 },
      (anyApi as any).messages.send,
      {
        room: "cron",
      },
    );

    expect(readCronSpecs(crons)).toEqual([
      {
        identifier: "every-minute-write",
        path: "messages:send",
        args: { room: "cron" },
        schedule: { type: "interval", seconds: 30 },
      },
    ]);

    // 官方组件引用只带 toReferencePath，cronJobs() 的 getFunctionName()
    // 会拒绝；根应用应通过 wrapper + ctx.scheduler 调度组件函数。
    expect(() =>
      crons.interval(
        "invalid-component-reference",
        { seconds: 30 },
        (componentsGeneric() as any).counter.counter.add as never,
        {},
      ),
    ).toThrow(/Expected function reference/);
  });

  test("静态 cron 只注册根应用任务，组件任务通过根 wrapper 调度", async () => {
    const component = {
      schema: defineSchema({
        counters: defineTable({ value: v.number() }),
      }),
      modules: {
        counter: {
          increment: mutation({
            args: { by: v.number() },
            returns: v.number(),
            handler: async (ctx: any, args: { by: number }) => {
              const doc = await ctx.db.query("counters").first();
              if (!doc) {
                await ctx.db.insert("counters", { value: args.by });
                return args.by;
              }
              const next = (doc.value as number) + args.by;
              await ctx.db.patch(doc._id, { value: next });
              return next;
            },
          }),
          read: query({
            args: {},
            returns: v.number(),
            handler: async (ctx: any) => {
              const doc = await ctx.db.query("counters").first();
              return (doc?.value as number | undefined) ?? 0;
            },
          }),
        },
      },
      // 非官方字段：即使组件对象里出现自己的 crons，也不应被引擎注册。
      crons: {
        isCrons: true,
        crons: {
          componentOnly: {
            name: "counter:increment",
            args: [{ by: 9 }],
            schedule: { type: "interval", seconds: 1 },
          },
        },
      },
    };
    const originalWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((value) => String(value)).join(" "));
    };
    let testEngine: Awaited<ReturnType<typeof createTestEngine>> | undefined;
    try {
      testEngine = await createTestEngine({
        modules: {
          demo: {
            triggerCounter: mutation({
              args: {},
              returns: v.string(),
              handler: (ctx: any) =>
                ctx.scheduler.runAfter(
                  60_000,
                  {
                    __convexFunctionPath: "counter:increment",
                    __componentPath: "counter",
                  },
                  { by: 1 },
                ),
            }),
          },
        },
        components: { counter: component },
        crons: {
          isCrons: true,
          crons: {
            rootTick: {
              name: "demo:triggerCounter",
              args: [],
              schedule: { type: "interval", seconds: 1 },
            },
            componentTick: {
              name: "counter:increment",
              args: [{ by: 99 }],
              schedule: { type: "interval", seconds: 1 },
            },
          },
        },
      });
      const { engine, database } = testEngine;
      const rows = (await database
        .prepare("SELECT name, path FROM _convex_crons ORDER BY name")
        .all()) as Array<{ name: string; path: string }>;
      // 只有根应用静态 cron；手写的组件路径和组件自带 crons 都被忽略。
      expect(rows).toEqual([{ name: "rootTick", path: "demo:triggerCounter" }]);
      expect(
        warnings.some((warning) => warning.includes("counter:increment")),
      ).toBe(true);

      await database
        .prepare("UPDATE _convex_crons SET next_run = ?")
        .bind(Date.now() - 1)
        .run();
      await engine.runDueJobs();

      const jobs = (await database
        .prepare(
          "SELECT path, component_path, status FROM _convex_jobs ORDER BY created_at",
        )
        .all()) as Array<{
        path: string;
        component_path: string;
        status: string;
      }>;
      expect(jobs).toEqual([
        {
          path: "counter:increment",
          component_path: "counter",
          status: "pending",
        },
      ]);

      // 把 wrapper 调度的组件任务拨到过去，执行后应更新组件命名空间的数据。
      await database
        .prepare("UPDATE _convex_jobs SET run_at = ? WHERE status = 'pending'")
        .bind(Date.now() - 1)
        .run();
      await engine.runDueJobs();
      expect(
        await engine.runQuery("counter:read", {}, { componentPath: "counter" }),
      ).toBe(1);
    } finally {
      console.warn = originalWarn;
      testEngine?.close();
    }
  });

  test("cron 声明会持久化、到期后执行，删除声明会清理旧任务", async () => {
    const database = createMemoryDatabase();
    const crons = {
      isCrons: true,
      crons: {
        每分钟写入: {
          name: "messages:send",
          args: [{ room: "cron", author: "cron", body: "tick" }],
          schedule: { type: "interval", minutes: 1 },
        },
      },
    };

    const first = await createTestEngine({ database, crons });
    try {
      const rows = (await database
        .prepare("SELECT name, path, next_run FROM _convex_crons")
        .all()) as Array<{ name: string; path: string; next_run: number }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.path).toBe("messages:send");

      // 把 next_run 拨到过去，手动触发一次 tick。
      await database
        .prepare("UPDATE _convex_crons SET next_run = ?")
        .bind(Date.now() - 1)
        .run();
      await first.engine.runDueJobs();
      expect(await first.engine.runQuery("messages:count")).toBe(1);
    } finally {
      first.close();
    }

    // 没有 crons 声明时，重建引擎会删掉遗留任务。
    const second = await createTestEngine({ database });
    try {
      const rows = (await database
        .prepare("SELECT name FROM _convex_crons")
        .all()) as Array<{ name: string }>;
      expect(rows).toHaveLength(0);
    } finally {
      second.close();
    }
  });
});

describe("persistent scheduler", () => {
  test("ctx.scheduler 写入数据库，重启后仍会执行", async () => {
    const database = createMemoryDatabase();
    const first = await createTestEngine({ database });
    try {
      const { value: jobId } = await first.engine.run((ctx) =>
        ctx.scheduler.runAt(0, "messages:send", {
          room: "scheduled",
          author: "system",
          body: "later",
        }),
      );
      expect(typeof jobId).toBe("string");
    } finally {
      first.close();
    }

    const second = await createTestEngine({ database });
    try {
      await second.engine.runDueJobs();
      const values = await second.engine.runQuery("messages:list", {
        room: "scheduled",
      });
      expect(values as unknown[]).toHaveLength(1);
    } finally {
      second.close();
    }
  });
});

describe("components", () => {
  const countTable = { value: v.number() };

  const component = {
    schema: defineSchema({ counters: defineTable(countTable) }),
    modules: {
      counter: {
        increment: mutation({
          args: { by: v.number() },
          returns: v.number(),
          handler: async (ctx: any, args: { by: number }) => {
            const existing = await ctx.db.query("counters").first();
            if (!existing) {
              await ctx.db.insert("counters", { value: args.by });
              return args.by;
            }
            const next = (existing.value as number) + args.by;
            await ctx.db.patch(existing._id, { value: next });
            return next;
          },
        }),
        read: query({
          args: {},
          returns: v.number(),
          handler: async (ctx: any) => {
            const existing = await ctx.db.query("counters").first();
            return (existing?.value as number | undefined) ?? 0;
          },
        }),
      },
    },
  };

  const rootModules = {
    demo: {
      bump: action({
        args: { by: v.number() },
        returns: v.number(),
        handler: async (ctx: any, args: { by: number }) =>
          ctx.runMutation(
            {
              __convexFunctionPath: "counter:increment",
              __componentPath: "counter",
            },
            { by: args.by },
          ),
      }),
      read: action({
        args: {},
        returns: v.number(),
        handler: async (ctx: any) =>
          ctx.runQuery(
            {
              __convexFunctionPath: "counter:read",
              __componentPath: "counter",
            },
            {},
          ),
      }),
    },
  };

  test("组件函数可通过组件路径调用，表名带命名空间隔离", async () => {
    const { engine, close, database } = await createTestEngine({
      modules: rootModules,
      components: { counter: component },
    });
    try {
      expect(await engine.runAction("demo:bump", { by: 2 })).toBe(2);
      expect(await engine.runAction("demo:bump", { by: 3 })).toBe(5);
      expect(await engine.runAction("demo:read", {})).toBe(5);

      // 直接以组件路径调用（官方客户端也可以这样带 componentPath）。
      expect(
        await engine.runQuery("counter:read", {}, { componentPath: "counter" }),
      ).toBe(5);

      // 物理表名带 `counter/` 前缀，根 schema 里没有 counters。
      const rows = (await database
        .prepare("SELECT DISTINCT table_name FROM _convex_documents")
        .all()) as Array<{ table_name: string }>;
      expect(rows.map((row) => row.table_name)).toContain("counter/counters");

      await expect(engine.runQuery("counter:read", {})).rejects.toThrow(
        /not registered/,
      );
    } finally {
      close();
    }
  });

  test("HTTP componentPath 需要管理权限，已有管理调用可访问组件", async () => {
    const { engine, close } = await createTestEngine({
      modules: rootModules,
      components: { counter: component },
    });
    try {
      await engine.runAction("demo:bump", { by: 4 });
      const handler = createHttpHandler(engine);
      const direct = request("/api/query", {
        method: "POST",
        body: JSON.stringify({
          path: "counter:read",
          componentPath: "counter",
          args: {},
        }),
      });
      expect((await handler(direct.clone())).status).toBe(403);
      const response = await handler(
        request("/api/query", {
          body: JSON.stringify({
            path: "counter:read",
            componentPath: "counter",
            args: [{}],
          }),
          method: "POST",
        }),
        { local: true },
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        status: string;
        value: unknown;
      };
      expect(body.status).toBe("success");
      expect(body.value).toBe(4);

      // /api/function 需要按组件路径找到函数种类。
      const generic = await handler(
        request("/api/function", {
          body: JSON.stringify({
            path: "counter:read",
            componentPath: "counter",
            // `/api/function` 的 args 是对象，不是数组（官方客户端 `function()` 的格式）。
            args: {},
          }),
          method: "POST",
        }),
        { local: true },
      );
      expect(generic.status).toBe(200);
      expect(((await generic.json()) as { value: unknown }).value).toBe(4);
    } finally {
      close();
    }
  });

  test("组件的 ctx.scheduler 默认调本组件函数", async () => {
    const { engine, close } = await createTestEngine({
      modules: rootModules,
      components: { counter: component },
    });
    try {
      const { value: jobId } = await engine.run(
        (ctx) => ctx.scheduler.runAt(0, "counter:increment", { by: 1 }),
        { componentPath: "counter" },
      );
      expect(typeof jobId).toBe("string");
      await engine.runDueJobs();
      expect(
        await engine.runQuery("counter:read", {}, { componentPath: "counter" }),
      ).toBe(1);
    } finally {
      close();
    }
  });
});

describe("validator 细节", () => {
  const modules = {
    demo: {
      optional: query({
        args: { name: v.optional(v.string()) },
        returns: v.string(),
        handler: (_ctx: unknown, args: { name?: string }) =>
          args.name ?? "none",
      }),
      numbers: query({
        args: { n: v.int64() },
        returns: v.int64(),
        handler: (_ctx: unknown, args: { n: bigint | number }) => args.n,
      }),
      union: query({
        args: { value: v.union(v.string(), v.number()) },
        returns: v.string(),
        handler: (_ctx: unknown, args: { value: string | number }) =>
          String(args.value),
      }),
      byId: query({
        args: { id: v.id("todos") },
        returns: v.string(),
        handler: (_ctx: unknown, args: { id: string }) => args.id,
      }),
      nested: query({
        args: {
          items: v.array(v.object({ n: v.number() })),
          meta: v.record(v.string(), v.number()),
        },
        returns: v.number(),
        handler: (
          _ctx: unknown,
          args: { items: Array<{ n: number }>; meta: Record<string, number> },
        ) => args.items.length + Object.keys(args.meta).length,
      }),
      literal: query({
        args: { kind: v.literal("a") },
        returns: v.null(),
        handler: () => null,
      }),
      badMutation: mutation({
        args: { body: v.string() },
        returns: v.string(),
        handler: async (ctx: any, args: { body: string }) => {
          await ctx.db.insert("messages", {
            room: "validator",
            author: "a",
            body: args.body,
            at: 1,
          });
          return 42 as never;
        },
      }),
    },
  };

  test("optional / int64 / union / id / 嵌套对象 / literal", async () => {
    const { engine, close } = await createTestEngine({ modules });
    try {
      expect(await engine.runQuery("demo:optional", {})).toBe("none");
      expect(await engine.runQuery("demo:optional", { name: "x" })).toBe("x");
      await expect(
        engine.runQuery("demo:optional", { name: 1 as never }),
      ).rejects.toBeInstanceOf(ArgumentValidationError);

      expect(await engine.runQuery("demo:numbers", { n: 3 })).toBe(3);
      expect(await engine.runQuery("demo:numbers", { n: 4n })).toBe(4n);
      await expect(
        engine.runQuery("demo:numbers", { n: "3" as never }),
      ).rejects.toBeInstanceOf(ArgumentValidationError);

      expect(await engine.runQuery("demo:union", { value: "a" })).toBe("a");
      expect(await engine.runQuery("demo:union", { value: 2 })).toBe("2");
      await expect(
        engine.runQuery("demo:union", { value: true as never }),
      ).rejects.toBeInstanceOf(ArgumentValidationError);

      expect(await engine.runQuery("demo:byId", { id: "abc" })).toBe("abc");
      await expect(
        engine.runQuery("demo:byId", { id: 1 as never }),
      ).rejects.toBeInstanceOf(ArgumentValidationError);

      expect(
        await engine.runQuery("demo:nested", {
          items: [{ n: 1 }, { n: 2 }],
          meta: { a: 1 },
        }),
      ).toBe(3);
      await expect(
        engine.runQuery("demo:nested", {
          items: [{ n: "1" } as never],
          meta: {},
        }),
      ).rejects.toBeInstanceOf(ArgumentValidationError);
      await expect(
        engine.runQuery("demo:nested", {
          items: [],
          meta: { a: "1" } as never,
        }),
      ).rejects.toBeInstanceOf(ArgumentValidationError);

      expect(await engine.runQuery("demo:literal", { kind: "a" })).toBeNull();
      await expect(
        engine.runQuery("demo:literal", { kind: "b" as never }),
      ).rejects.toBeInstanceOf(ArgumentValidationError);
    } finally {
      close();
    }
  });

  test("参数校验错误经 HTTP 返回 560", async () => {
    const { engine, close } = await createTestEngine();
    try {
      const handler = createHttpHandler(engine);
      const response = await handler(
        request("/api/query", {
          body: JSON.stringify({
            path: "messages:list",
            args: [{ room: 1 }],
          }),
        }),
      );
      expect(response.status).toBe(560);
      const body = (await response.json()) as { errorMessage: string };
      expect(body.errorMessage).toContain("ArgumentValidationError");
      expect(body.errorMessage).toContain("room");
    } finally {
      close();
    }
  });

  test("mutation 返回值校验失败时不落库", async () => {
    // 保留默认 messages 模块，方便用 messages:count 断言没有写入。
    const { engine, close } = await createTestEngine({
      modules: { ...testModules(), demo: modules.demo },
    });
    try {
      await expect(
        engine.runMutation("demo:badMutation", { body: "x" }),
      ).rejects.toBeInstanceOf(ReturnsValidationError);
      expect(await engine.runQuery("messages:count", {})).toBe(0);
    } finally {
      close();
    }
  });
});

describe("scheduler 细节", () => {
  test("runAfter 未到期不会执行，cancel 后也不再执行", async () => {
    const { engine, close, database } = await createTestEngine();
    try {
      const { value: futureId } = await engine.run((ctx) =>
        ctx.scheduler.runAfter(60_000, "messages:send", {
          room: "later",
          author: "a",
          body: "later",
        }),
      );
      await engine.runDueJobs();
      expect(await engine.runQuery("messages:count", {})).toBe(0);

      const future = (await database
        .prepare("SELECT status, run_at FROM _convex_jobs WHERE id = ?")
        .bind(futureId)
        .all()) as Array<{ status: string; run_at: number }>;
      expect(future[0]?.status).toBe("pending");
      expect(future[0]?.run_at).toBeGreaterThan(Date.now());

      const { value: cancelledId } = await engine.run(async (ctx) => {
        const id = await ctx.scheduler.runAt(0, "messages:send", {
          room: "cancelled",
          author: "a",
          body: "cancelled",
        });
        await ctx.scheduler.cancel(id);
        return id;
      });
      await engine.runDueJobs();
      expect(await engine.runQuery("messages:count", {})).toBe(0);

      const cancelled = (await database
        .prepare("SELECT status FROM _convex_jobs WHERE id = ?")
        .bind(cancelledId)
        .all()) as Array<{ status: string }>;
      expect(cancelled[0]?.status).toBe("cancelled");
    } finally {
      close();
    }
  });

  test("computeNextRun 覆盖所有 schedule 与 cron 边界", () => {
    const now = Date.UTC(2026, 0, 1, 2, 0); // 2026-01-01 02:00 UTC（周四）

    expect(computeNextRun({ type: "interval", hours: 2 }, now)).toBe(
      now + 2 * 60 * 60 * 1000,
    );
    expect(computeNextRun({ type: "hourly", minuteUTC: 30 }, now)).toBe(
      Date.UTC(2026, 0, 1, 2, 30),
    );
    expect(
      computeNextRun({ type: "weekly", dayOfWeek: "monday", hourUTC: 3 }, now),
    ).toBe(Date.UTC(2026, 0, 5, 3, 0));
    expect(computeNextRun({ type: "monthly", day: 31, hourUTC: 0 }, now)).toBe(
      Date.UTC(2026, 0, 31, 0, 0),
    );
    // 2 月没有 30 日：从 1 月 30 日往后应该落到 3 月 30 日。
    expect(
      computeNextRun(
        { type: "monthly", day: 30, hourUTC: 0 },
        Date.UTC(2026, 0, 30, 1, 0),
      ),
    ).toBe(Date.UTC(2026, 2, 30, 0, 0));

    // 步长 / 范围 / 列表。
    expect(computeNextRun({ type: "cron", cron: "*/15 7 * * *" }, now)).toBe(
      Date.UTC(2026, 0, 1, 7, 0),
    );
    expect(computeNextRun({ type: "cron", cron: "10-20/5 7 * * *" }, now)).toBe(
      Date.UTC(2026, 0, 1, 7, 10),
    );
    // 日期和星期同时受限时标准 cron 用“或”：2026-12-01 是周二，
    // `0 0 1 * 1` 的下一次应是 12-07（周一），而不是等到下个“1 号且周一”。
    expect(
      computeNextRun(
        { type: "cron", cron: "0 0 1 * 1" },
        Date.UTC(2026, 11, 1, 0, 0),
      ),
    ).toBe(Date.UTC(2026, 11, 7, 0, 0));

    expect(computeNextRun({ type: "cron", cron: "5 7 * * 1,3" }, now)).toBe(
      Date.UTC(2026, 0, 5, 7, 5),
    );

    expect(() => parseCron("1 2 3")).toThrow(/5 fields/);
    expect(() => parseCron("61 * * * *")).toThrow(/Invalid cron field/);
    expect(() => computeNextRun({ type: "cron", cron: "bad" }, now)).toThrow();
  });
});

describe("http action 细节", () => {
  test("方法不匹配 404；handler 抛错 / 返回非 Response 都是 500", async () => {
    const router = httpRouter();
    router.route({
      path: "/only-get",
      method: "GET",
      handler: httpAction(async () => Response.json({ ok: true })),
    });
    router.route({
      path: "/throws",
      method: "GET",
      handler: httpAction(async () => {
        throw new Error("boom");
      }),
    });
    router.route({
      path: "/not-response",
      method: "GET",
      handler: httpAction(async () => ({ ok: true }) as never),
    });

    const { engine, close } = await createTestEngine({ httpRouters: [router] });
    try {
      const handler = createHttpHandler(engine);

      const mismatch = await handler(
        request("/_http/only-get", { method: "POST" }),
      );
      expect(mismatch.status).toBe(404);

      const thrown = await handler(request("/_http/throws"));
      expect(thrown.status).toBe(500);
      expect(await thrown.json()).toMatchObject({ status: "error" });

      const invalid = await handler(request("/_http/not-response"));
      expect(invalid.status).toBe(500);
      expect(JSON.stringify(await invalid.json())).toContain(
        "must return a Response",
      );
    } finally {
      close();
    }
  });

  test("HTTP action 上下文可以调用 query / mutation", async () => {
    const router = httpRouter();
    router.route({
      path: "/write",
      method: "POST",
      handler: httpAction(async (ctx, req) => {
        const body = (await req.json()) as { text: string };
        await ctx.runMutation("messages:send", {
          room: "http",
          author: "http-action",
          body: body.text,
        });
        const count = await ctx.runQuery("messages:count", {});
        return Response.json({ count });
      }),
    });

    const { engine, close } = await createTestEngine({ httpRouters: [router] });
    try {
      const handler = createHttpHandler(engine);
      const response = await handler(
        request("/_http/write", {
          body: JSON.stringify({ text: "hello" }),
          method: "POST",
        }),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ count: 1 });

      const messages = await engine.runQuery("messages:list", { room: "http" });
      expect(messages as unknown[]).toHaveLength(1);
    } finally {
      close();
    }
  });
});

describe("components 细节", () => {
  const notesComponent = {
    schema: defineSchema({ notes: defineTable({ text: v.string() }) }),
    modules: {
      notes: {
        add: mutation({
          args: { text: v.string() },
          returns: v.string(),
          handler: async (ctx: any, args: { text: string }) =>
            ctx.db.insert("notes", { text: args.text }),
        }),
        list: query({
          args: {},
          returns: v.array(v.any()),
          handler: async (ctx: any) => ctx.db.query("notes").collect(),
        }),
      },
    },
  };

  const parentComponent = {
    schema: defineSchema({ items: defineTable({ value: v.number() }) }),
    modules: {
      items: {
        add: mutation({
          args: { value: v.number() },
          returns: v.string(),
          handler: async (ctx: any, args: { value: number }) =>
            ctx.db.insert("items", { value: args.value }),
        }),
        read: query({
          args: {},
          returns: v.number(),
          handler: async (ctx: any) => {
            const doc = await ctx.db.query("items").first();
            return (doc?.value as number | undefined) ?? 0;
          },
        }),
        secret: internalQuery({
          args: {},
          returns: v.number(),
          handler: () => 7,
        }),
        getById: query({
          args: { id: v.string() },
          returns: v.any(),
          handler: async (ctx: any, args: { id: string }) =>
            ctx.db.get(args.id),
        }),
        wrongTable: query({
          args: {},
          returns: v.array(v.any()),
          handler: async (ctx: any) => ctx.db.query("messages").collect(),
        }),
      },
    },
    components: { notes: notesComponent },
  };

  const rootModules = {
    demo: {
      send: mutation({
        args: { body: v.string() },
        returns: v.string(),
        handler: async (ctx: any, args: { body: string }) =>
          ctx.db.insert("messages", {
            room: "root",
            author: "root",
            body: args.body,
            at: 1,
          }),
      }),
      callSecret: action({
        args: {},
        returns: v.number(),
        handler: async (ctx: any) =>
          ctx.runQuery(
            {
              __convexFunctionPath: "items:secret",
              __componentPath: "parent",
            },
            {},
          ),
      }),
    },
  };

  test("嵌套组件：路径、物理表与前缀调用", async () => {
    const { engine, close, database } = await createTestEngine({
      modules: rootModules,
      components: { parent: parentComponent },
    });
    try {
      const { value: noteId } = await engine.runMutation(
        "notes:add",
        { text: "hello" },
        { componentPath: "parent.notes" },
      );
      expect(typeof noteId).toBe("string");

      const notes = (await engine.runQuery(
        "notes:list",
        {},
        { componentPath: "parent.notes" },
      )) as Array<{ text: string }>;
      expect(notes.map((note) => note.text)).toEqual(["hello"]);

      await engine.runMutation(
        "items:add",
        { value: 1 },
        { componentPath: "parent" },
      );

      const rows = (await database
        .prepare("SELECT DISTINCT table_name FROM _convex_documents")
        .all()) as Array<{ table_name: string }>;
      expect(rows.map((row) => row.table_name)).toContain("parent/notes/notes");
      expect(rows.map((row) => row.table_name)).toContain("parent/items");

      // dashboard 的组件 / 模块列表也要包含组件。
      const components = await engine.runQuery(
        "_system/frontend/components:list",
        {},
        { allowInternal: true },
      );
      expect(components).toEqual([
        { path: "parent" },
        { path: "parent.notes" },
      ]);

      const moduleTree = (await engine.runQuery(
        "_system/frontend/modules:listForAllComponents",
        {},
        { allowInternal: true },
      )) as Array<[string | null, unknown[]]>;
      expect(moduleTree.map(([path]) => path)).toEqual([
        null,
        "parent",
        "parent.notes",
      ]);
    } finally {
      close();
    }
  });

  test("组件隔离：看不到根表 / 根文档，internal 需要服务端调用", async () => {
    const { engine, close } = await createTestEngine({
      modules: rootModules,
      components: { parent: parentComponent },
    });
    try {
      const { value: messageId } = await engine.runMutation("demo:send", {
        body: "root",
      });

      // 组件不能读根应用的表。
      await expect(
        engine.runQuery("items:wrongTable", {}, { componentPath: "parent" }),
      ).rejects.toThrow(/not defined in the schema/);

      // 组件 db.get 也看不到根应用的文档。
      expect(
        await engine.runQuery(
          "items:getById",
          { id: messageId },
          { componentPath: "parent" },
        ),
      ).toBeNull();

      // internal 函数不能直接被客户端调用，但可以被根 action 调用。
      await expect(
        engine.runQuery("items:secret", {}, { componentPath: "parent" }),
      ).rejects.toThrow(/internal/);
      expect(await engine.runAction("demo:callSecret", {})).toBe(7);

      // 未挂载的组件路径给出明确错误。
      await expect(
        engine.runQuery("items:read", {}, { componentPath: "missing" }),
      ).rejects.toThrow(/not mounted/);
    } finally {
      close();
    }
  });
});

describe("app_metrics（prefix）", () => {
  test("带 prefix 时 metric 解析正确，返回非空序列 / 日志对象", async () => {
    const { engine, close } = await createTestEngine({ prefix: "/convex" });
    try {
      await engine.runMutation("messages:send", {
        room: "metrics",
        author: "a",
        body: "hello",
      });
      const handler = createHttpHandler(engine);
      const query = (metric: string) =>
        handler(request(`/convex/api/app_metrics/${metric}`), { local: true });

      // 窗口用 dashboard 实际发送的毫秒数，num_buckets=2。
      const start = Date.now() - 60_000;
      const window = JSON.stringify({
        start,
        end: start + 60_000,
        num_buckets: 2,
      });

      const rate = await query(
        `udf_rate?window=${encodeURIComponent(window)}&metric=invocations`,
      );
      expect(rate.status).toBe(200);
      const rateBody = (await rate.json()) as Array<[unknown, number | null]>;
      expect(rateBody).toHaveLength(2);
      // 数字毫秒窗口也会被正确解析（不是只用 fallback 的最近一小时）。
      expect(rateBody[0]?.[0]).toEqual({
        secs_since_epoch: Math.floor(start / 1000),
        nanos_since_epoch: (start % 1000) * 1_000_000,
      });

      const logs = await query("stream_function_logs?cursor=0");
      expect(logs.status).toBe(200);
      const logsBody = (await logs.json()) as {
        entries?: Array<{ identifier: string }>;
        newCursor?: number;
      };
      expect(Array.isArray(logsBody.entries)).toBe(true);
      expect(logsBody.entries?.[0]?.identifier).toBe("messages:send");
      expect(typeof logsBody.newCursor).toBe("number");

      const concurrency = await query(
        `function_concurrency?window=${encodeURIComponent(window)}`,
      );
      const concurrencyBody = await concurrency.json();
      expect(Array.isArray(concurrencyBody)).toBe(false);
      expect(typeof concurrencyBody).toBe("object");
    } finally {
      close();
    }
  });
});

describe("执行指标持久化", () => {
  test("Engine 重启后仍能读取之前的指标", async () => {
    const database = createMemoryDatabase();
    const first = await createTestEngine({ database });
    try {
      await first.engine.runQuery("messages:count");
    } finally {
      first.close();
    }
    const second = await createTestEngine({ database });
    try {
      const metrics = second.engine.metricsLogs();
      expect(
        metrics.some(
          (metric) =>
            metric.path === "messages:count" && metric.status === "success",
        ),
      ).toBe(true);
    } finally {
      second.close();
      void database.dispose();
    }
  });
});

describe("dashboard 设置接口", () => {
  test("usage limits 可增删改，get_current_usage 形状正确", async () => {
    const { engine, close } = await createTestEngine();
    try {
      const handler = createHttpHandler(engine);

      const created = await handler(
        request("/create_usage_limit", {
          body: JSON.stringify({
            metric: "functionCalls",
            window: "month",
            limitType: "warning",
            limit: 100,
            enabled: true,
          }),
        }),
        { local: true },
      );
      expect(created.status).toBe(200);
      const limit = (await created.json()) as { id: string; limit: number };
      expect(limit.limit).toBe(100);

      const list = await handler(request("/list_usage_limits"), {
        local: true,
      });
      const listed = (await list.json()) as {
        usageLimits: Array<{ id: string }>;
      };
      expect(listed.usageLimits.map((entry) => entry.id)).toEqual([limit.id]);

      const updated = await handler(
        request(`/update_usage_limit/${limit.id}`, {
          body: JSON.stringify({ limit: 50 }),
        }),
        { local: true },
      );
      expect(((await updated.json()) as { limit: number }).limit).toBe(50);

      const deleted = await handler(
        request(`/delete_usage_limit/${limit.id}`, { method: "POST" }),
        { local: true },
      );
      expect(deleted.status).toBe(200);
      const after = await handler(request("/list_usage_limits"), {
        local: true,
      });
      expect(
        ((await after.json()) as { usageLimits: unknown[] }).usageLimits,
      ).toHaveLength(0);

      // dashboard 读的是 metrics[metric].usage.current_day / current_month。
      const usage = await handler(request("/get_current_usage"), {
        local: true,
      });
      const metrics = (
        (await usage.json()) as {
          metrics: Record<
            string,
            { usage: { current_day: number; current_month: number } }
          >;
        }
      ).metrics;
      expect(metrics.functionCalls?.usage).toEqual({
        current_day: 0,
        current_month: 0,
      });
      expect(metrics.databaseIoGb?.usage.current_month).toBe(0);
    } finally {
      close();
    }
  });

  test("dashboardIntegrations:default 返回数组，可保存 / 删除", async () => {
    const { engine, close } = await createTestEngine();
    try {
      expect(
        await engine.runQuery(
          "_system/frontend/dashboardIntegrations:default",
          {},
          { allowInternal: true },
        ),
      ).toEqual([]);

      await engine.runMutation(
        "_system/frontend/dashboardIntegrations:set",
        {
          kind: "sentry",
          name: "Sentry",
          config: { dsn: "https://example.invalid/1" },
        },
        { allowInternal: true },
      );
      const configured = (await engine.runQuery(
        "_system/frontend/dashboardIntegrations:default",
        {},
        { allowInternal: true },
      )) as Array<{ kind: string; config?: Record<string, string> }>;
      expect(configured).toHaveLength(1);
      expect(configured[0]).toMatchObject({
        kind: "sentry",
        config: { dsn: "https://example.invalid/1" },
      });

      await engine.runMutation(
        "_system/frontend/dashboardIntegrations:delete",
        { kind: "sentry" },
        { allowInternal: true },
      );
      expect(
        await engine.runQuery(
          "_system/frontend/dashboardIntegrations:default",
          {},
          { allowInternal: true },
        ),
      ).toEqual([]);
    } finally {
      close();
    }
  });
});

describe("scheduler rollback", () => {
  test("mutation 回滚时不留下定时任务", async () => {
    const { engine, close, database } = await createTestEngine();
    try {
      await expect(
        engine.run(async (ctx) => {
          await ctx.scheduler.runAt(0, "messages:send", {
            room: "r",
            author: "a",
            body: "never",
          });
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");

      const rows = (await database
        .prepare("SELECT id FROM _convex_jobs")
        .all()) as Array<{ id: string }>;
      expect(rows).toHaveLength(0);
    } finally {
      close();
    }
  });
});
