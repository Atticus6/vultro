import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { createHttpApi, mutation, query } from "../src/index.ts";
import { createTestRuntime } from "./helpers.ts";

const schema = defineSchema({
  notes: defineTable({ text: v.string(), done: v.boolean() }).index("by_text", ["text"]),
});

const modules = {
  notes: {
    add: mutation({
      args: { text: v.string() },
      handler: async (ctx: any, args: { text: string }) =>
        ctx.db.insert("notes", { text: args.text, done: false }),
    }),
    list: query({
      args: {},
      handler: async (ctx: any) => ctx.db.query("notes").collect(),
    }),
  },
};

function setup() {
  return createTestRuntime({ schema, modules });
}

describe("_system/frontend 兼容层", () => {
  test("modules / schemas / table mapping", async () => {
    const { runtime, db } = setup();
    try {
      await runtime.runPublicQuery("notes:list", {});
      const modulesResult = await runtime.runQuery(
        "_system/frontend/modules:listForAllComponents",
        {},
        { allowSystem: true },
      );
      const list = modulesResult.result as Array<[null, Array<[string, any]>]>;
      expect(list[0]?.[0]).toBeNull();
      const notesModule = list[0]?.[1].find(([path]) => path === "notes.js");
      expect(notesModule?.[1].functions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "add",
            udfType: "Mutation",
            visibility: { kind: "public" },
          }),
        ]),
      );

      const schemas = await runtime.runQuery(
        "_system/frontend/getSchemas:default",
        {},
        { allowSystem: true },
      );
      const schemaJson = JSON.parse((schemas.result as { active: string }).active);
      expect(schemaJson.schemaValidation).toBe(true);
      expect(schemaJson.tables[0]).toMatchObject({
        tableName: "notes",
        documentType: {
          type: "object",
          value: {
            text: { fieldType: { type: "string" }, optional: false },
            done: { fieldType: { type: "boolean" }, optional: false },
          },
        },
        indexes: [{ indexDescriptor: "by_text", fields: ["text"] }],
      });

      const mapping = await runtime.runQuery(
        "_system/frontend/getTableMapping:default",
        {},
        { allowSystem: true },
      );
      expect(Object.values(mapping.result as Record<string, string>)).toContain("notes");
    } finally {
      db.close();
    }
  });

  test("分页 / 过滤 / 文档读写", async () => {
    const { runtime, db } = setup();
    try {
      const id = (await runtime.runMutation("notes:add", { text: "alpha" })).result as string;
      await runtime.runMutation("notes:add", { text: "beta" });

      const page = await runtime.runQuery(
        "_system/frontend/paginatedTableDocuments",
        {
          paginationOpts: { numItems: 1, cursor: "0" },
          table: "notes",
          filters: null,
          componentId: null,
        },
        { allowSystem: true },
      );
      const body = page.result as {
        page: Array<{ text: string }>;
        isDone: boolean;
        continueCursor: string;
      };
      expect(body.page).toHaveLength(1);
      expect(body.isDone).toBe(false);
      expect(body.continueCursor).toBe("1");

      const filtered = await runtime.runQuery(
        "_system/frontend/paginatedTableDocuments",
        {
          paginationOpts: { numItems: 10, cursor: "0" },
          table: "notes",
          filters: btoa(
            JSON.stringify({
              order: "asc",
              clauses: [{ field: "text", op: "eq", value: "beta", enabled: true }],
            }),
          ),
          componentId: null,
        },
        { allowSystem: true },
      );
      expect((filtered.result as { page: Array<{ text: string }> }).page).toEqual([
        expect.objectContaining({ text: "beta" }),
      ]);

      await runtime.runMutation(
        "_system/frontend/patchDocumentsFields",
        { table: "notes", ids: [id], fields: { done: true } },
        { allowSystem: true },
      );
      const notes = await runtime.runPublicQuery("notes:list", {});
      expect(notes.result).toEqual(
        expect.arrayContaining([expect.objectContaining({ _id: id, done: true })]),
      );

      const byId = await runtime.runQuery(
        "_system/frontend/getById:default",
        { id },
        { allowSystem: true },
      );
      expect(byId.result).toMatchObject({ _id: id, text: "alpha" });
    } finally {
      db.close();
    }
  });

  test("普通客户端不能调用系统 UDF", async () => {
    const { runtime, db } = setup();
    try {
      await expect(
        runtime.runPublicQuery("_system/frontend/getVersion:default", {}),
      ).rejects.toThrow("internal");
    } finally {
      db.close();
    }
  });

  test("HTTP 只有 Convex admin key 可以调用系统 UDF", async () => {
    const { runtime, db } = setup();
    try {
      const api = createHttpApi(runtime, { adminToken: "secret" });
      const call = (authorization?: string) =>
        api(
          new Request("http://localhost/api/query", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(authorization ? { authorization } : {}),
            },
            body: JSON.stringify({
              path: "_system/frontend/getVersion:default",
              args: [{}],
            }),
          }),
        );

      // Convex 的 UDF 错误使用 HTTP 560。
      expect((await call()).status).toBe(560);
      const unauthorized = await call("Convex wrong");
      expect(unauthorized.status).toBe(560);
      expect(await unauthorized.json()).toMatchObject({
        status: "error",
        errorMessage: expect.stringContaining("internal"),
      });

      const authorized = await call("Convex secret");
      expect(await authorized.json()).toMatchObject({
        status: "success",
        value: "1.49.0",
      });
    } finally {
      db.close();
    }
  });
});

describe("Schedules / History 系统 UDF", () => {
  test("paginatedScheduledJobs 映射 scheduler 数据", async () => {
    const { runtime, db } = setup();
    try {
      const job = runtime.scheduler.create(
        "notes:add",
        { text: "scheduled" },
        Date.now() + 60_000,
        "mutation",
      );
      runtime.scheduler.insert(job);

      const result = await runtime.runQuery(
        "_system/frontend/paginatedScheduledJobs:default",
        { paginationOpts: { numItems: 10, cursor: "0" }, udfPath: undefined },
        { allowSystem: true },
      );
      const page = result.result as {
        page: Array<{
          _id: string;
          udfPath: string;
          nextTs: bigint;
          udfArgs: ArrayBuffer;
          state: { type: string };
        }>;
        isDone: boolean;
      };
      expect(page.page).toHaveLength(1);
      expect(page.page[0]).toMatchObject({
        _id: job.id,
        udfPath: "notes:add",
        state: { type: "pending" },
      });
      expect(Number(page.page[0]!.nextTs / 1_000_000n)).toBe(job.runAt);
      const decodedArgs = JSON.parse(new TextDecoder().decode(page.page[0]!.udfArgs));
      expect(decodedArgs).toEqual([{ text: "scheduled" }]);
      expect(page.isDone).toBe(true);
    } finally {
      db.close();
    }
  });

  test("listCronJobs 映射 cron 数据", async () => {
    const { runtime, db } = setup();
    try {
      const nextRun = Date.now() + 3_600_000;
      runtime.crons.sync([
        {
          name: "daily notes",
          path: "notes:add",
          args: { text: "cron" },
          schedule: { type: "daily", hourUTC: 0, minuteUTC: 0 },
        },
      ]);

      const result = await runtime.runQuery(
        "_system/frontend/listCronJobs:default",
        {},
        { allowSystem: true },
      );
      const jobs = result.result as Array<{
        name: string;
        cronSpec: { udfPath: string; cronSchedule: { type: string; hourUTC: bigint } };
        nextRun: { nextTs: bigint };
      }>;
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({
        name: "daily notes",
        cronSpec: {
          udfPath: "notes:add",
          cronSchedule: { type: "daily", hourUTC: 0n },
        },
      });
      expect(Number(jobs[0]!.nextRun.nextTs / 1_000_000n)).toBeGreaterThan(Date.now());
      expect(nextRun).toBeGreaterThan(Date.now());
    } finally {
      db.close();
    }
  });

  test("paginatedDeploymentEvents 映射文档变更历史", async () => {
    const { runtime, db } = setup();
    try {
      await runtime.runMutation("notes:add", { text: "history" });
      const result = await runtime.runQuery(
        "_system/frontend/paginatedDeploymentEvents:default",
        {
          paginationOpts: { numItems: 10, cursor: "0" },
          filters: { minDate: 0 },
        },
        { allowSystem: true },
      );
      const page = result.result as {
        page: Array<{
          action: string;
          metadata: { table: string; document_ids: string[] };
          _creationTime: number;
        }>;
        isDone: boolean;
      };
      expect(page.page[0]).toMatchObject({
        action: "add_documents",
        metadata: { table: "notes" },
      });
      expect(page.page[0]!.metadata.document_ids).toHaveLength(1);
      expect(page.isDone).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe("官方 dashboard app_metrics", () => {
  test("stream_function_logs 返回执行日志并支持 cursor", async () => {
    const { runtime, db } = setup();
    try {
      await runtime.runPublicQuery("notes:list", {});
      const api = createHttpApi(runtime, { adminToken: "secret" });
      const call = (authorization?: string) =>
        api(
          new Request("http://localhost/api/app_metrics/stream_function_logs?cursor=0", {
            headers: authorization ? { authorization } : {},
          }),
        );

      const unauthorized = await call();
      expect(unauthorized.status).toBe(403);

      const response = await call("Convex secret");
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        entries: Array<{ identifier: string; udfType: string; kind: string }>;
        newCursor: number;
      };
      expect(body.entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            identifier: "notes:list",
            udfType: "Query",
            kind: "Completion",
          }),
        ]),
      );
      expect(body.newCursor).toBeGreaterThan(0);

      const empty = await api(
        new Request(
          `http://localhost/api/app_metrics/stream_function_logs?cursor=${body.newCursor + 1000}`,
          { headers: { authorization: "Convex secret" } },
        ),
      );
      expect(await empty.json()).toMatchObject({ entries: [] });
    } finally {
      db.close();
    }
  });

  test("scheduled_job_lag / top-k 接口返回稳定空数据", async () => {
    const { runtime, db } = setup();
    try {
      const api = createHttpApi(runtime, { adminToken: "secret" });
      const lag = await api(
        new Request("http://localhost/api/app_metrics/scheduled_job_lag", {
          headers: { authorization: "Convex secret" },
        }),
      );
      const lagBody = (await lag.json()) as unknown[];
      expect(lagBody).toHaveLength(60);

      const top = await api(
        new Request(
          "http://localhost/api/app_metrics/function_call_count_top_k?k=5",
          { headers: { authorization: "Convex secret" } },
        ),
      );
      expect(await top.json()).toEqual([]);

      const concurrency = await api(
        new Request("http://localhost/api/app_metrics/function_concurrency", {
          headers: { authorization: "Convex secret" },
        }),
      );
      expect(await concurrency.json()).toEqual({});
    } finally {
      db.close();
    }
  });
});

describe("官方 dashboard 组件数据路由", () => {
  const componentSchema = defineSchema({
    items: defineTable({ text: v.string() }),
  });
  const componentModules = {
    counter: {
      add: mutation({
        args: { text: v.string() },
        handler: async (ctx: any, args: { text: string }) =>
          ctx.db.insert("items", { text: args.text }),
      }),
    },
  };

  function setupWithComponent() {
    return createTestRuntime({
      schema,
      modules,
      components: {
        counter: { schema: componentSchema, modules: componentModules },
      },
    });
  }

  test("getTableMapping / getSchemas 按 componentId 返回组件表", async () => {
    const { runtime, db } = setupWithComponent();
    try {
      const mapping = await runtime.runQuery(
        "_system/frontend/getTableMapping",
        { componentId: "counter" },
        { allowSystem: true },
      );
      expect(Object.values(mapping.result as Record<string, string>)).toEqual(["items"]);

      const schemas = await runtime.runQuery(
        "_system/frontend/getSchemas",
        { componentId: "counter" },
        { allowSystem: true },
      );
      const parsed = JSON.parse((schemas.result as { active: string }).active);
      expect(parsed.tables.map((table: { tableName: string }) => table.tableName)).toEqual([
        "items",
      ]);

      // WebSocket 的批量 query 也必须走同一套组件路由。
      const batch = await runtime.runQueryBatch(
        [
          {
            path: "_system/frontend/getTableMapping",
            args: { componentId: "counter" },
            publicOnly: true,
          },
        ],
        { allowSystem: true },
      );
      expect(Object.values(batch[0]!.result as Record<string, string>)).toEqual(["items"]);
    } finally {
      db.close();
    }
  });

  test("addDocument / paginatedTableDocuments / getById 写入并读取组件表", async () => {
    const { runtime, db } = setupWithComponent();
    try {
      const added = await runtime.runMutation(
        "_system/frontend/addDocument",
        {
          componentId: "counter",
          table: "items",
          documents: [{ text: "from dashboard" }],
        },
        { allowSystem: true },
      );
      expect(added.result).toEqual({ success: true });

      const page = await runtime.runQuery(
        "_system/frontend/paginatedTableDocuments",
        {
          componentId: "counter",
          table: "items",
          paginationOpts: { numItems: 10, cursor: "0" },
        },
        { allowSystem: true },
      );
      const documents = (page.result as { page: Array<{ _id: string; text: string }> }).page;
      expect(documents).toHaveLength(1);
      expect(documents[0]!.text).toBe("from dashboard");

      // app 的 notes 表不能看到组件文档。
      const appPage = await runtime.runQuery(
        "_system/frontend/paginatedTableDocuments",
        { table: "notes", paginationOpts: { numItems: 10, cursor: "0" } },
        { allowSystem: true },
      );
      expect((appPage.result as { page: unknown[] }).page).toHaveLength(0);

      const single = await runtime.runQuery(
        "_system/frontend/getById",
        { componentId: "counter", id: documents[0]!._id },
        { allowSystem: true },
      );
      expect(single.result).toMatchObject({ text: "from dashboard" });
    } finally {
      db.close();
    }
  });

  test("/api/shapes2 返回组件 Shape 并校验 admin 权限", async () => {
    const { runtime, db } = setupWithComponent();
    try {
      const api = createHttpApi(runtime, { adminToken: "secret" });
      const unauthorized = await api(
        new Request("http://localhost/api/shapes2?component=counter"),
      );
      expect(unauthorized.status).toBe(403);

      const response = await api(
        new Request("http://localhost/api/shapes2?component=counter", {
          headers: { authorization: "Convex secret" },
        }),
      );
      expect(response.status).toBe(200);
      const shapes = (await response.json()) as Record<string, any>;
      expect(shapes.items).toMatchObject({
        type: "Object",
        fields: expect.arrayContaining([
          expect.objectContaining({
            fieldName: "text",
            optional: false,
            shape: { type: "String" },
          }),
          expect.objectContaining({
            fieldName: "_id",
            shape: { type: "Id", tableName: "items" },
          }),
        ]),
      });

      const appShapes = (await (
        await api(
          new Request("http://localhost/api/shapes2", {
            headers: { authorization: "Convex secret" },
          }),
        )
      ).json()) as Record<string, any>;
      expect(Object.keys(appShapes)).toEqual(["notes"]);
    } finally {
      db.close();
    }
  });
});

describe("官方 dashboard json_schemas", () => {
  test("按组件返回表结构，未授权时拒绝", async () => {
    const { runtime, db } = setup();
    try {
      const api = createHttpApi(runtime, { adminToken: "secret" });
      expect(
        (await api(new Request("http://localhost/api/json_schemas"))).status,
      ).toBe(403);

      const response = await api(
        new Request("http://localhost/api/json_schemas?byComponent=true", {
          headers: { authorization: "Convex secret" },
        }),
      );
      const body = (await response.json()) as Record<string, Record<string, unknown>>;
      expect(Object.keys(body[""] ?? {})).toEqual(["notes"]);
      expect(body[""]?.notes).toMatchObject({ type: "object" });
    } finally {
      db.close();
    }
  });
});

describe("官方 dashboard 设置 / 集成平台 API", () => {
  test("usage limits / integration endpoints 返回稳定空数据", async () => {
    const { runtime, db } = setup();
    try {
      const api = createHttpApi(runtime, { adminToken: "secret" });
      const get = (path: string) =>
        api(
          new Request(`http://localhost${path}`, {
            headers: { authorization: "Convex secret" },
          }),
        );
      const post = (path: string) =>
        api(
          new Request(`http://localhost${path}`, {
            method: "POST",
            headers: { authorization: "Convex secret" },
          }),
        );

      expect(await (await get("/list_usage_limits")).json()).toEqual({ usageLimits: [] });
      const usage = (await (await get("/get_current_usage")).json()) as {
        metrics: Record<string, { usage: { current_day: number } }>;
        seedStatus: string;
      };
      expect(usage.seedStatus).toBe("complete");
      expect(usage.metrics.functionCalls!.usage.current_day).toBeGreaterThanOrEqual(0);
      expect(await (await post("/pause_deployment")).json()).toEqual({ ok: true });
      expect(await (await post("/unpause_deployment")).json()).toEqual({ ok: true });
      expect(await (await get("/data/list_active_syncs")).json()).toEqual({ syncs: [] });
      expect(await (await post("/create_log_stream")).json()).toEqual({ ok: true });
      expect((await post("/delete_usage_limit/x")).status).toBe(404);
    } finally {
      db.close();
    }
  });
});
