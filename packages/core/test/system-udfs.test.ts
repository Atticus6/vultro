import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  createHttpApi,
  mutation,
  query,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
} from "../src/index.ts";
import { Runtime } from "../src/runtime.ts";
import { createSqlExecutorFromQueryable } from "../src/sql.ts";
import { createTestRuntime } from "./helpers.ts";
import { sqliteStore } from "../../docstore-sqlite/src/index.ts";
import "../../docstore-sqlite/src/runtime.ts";

const schema = defineSchema({
  notes: defineTable({ text: v.string(), done: v.boolean() })
    .index("by_text", ["text"])
    .searchIndex("search_text", {
      searchField: "text",
      filterFields: ["done"],
    }),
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
    listUpper: query({
      args: {},
      handler: async (ctx: any) => {
        const rows = await ctx.db.query("notes").collect();
        const first = await ctx.db.get(rows[0]._id);
        return {
          texts: rows.map((row: any) => row.text.toUpperCase()),
          first: first.text,
        };
      },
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
      // 官方 dashboard 的 Schema 图与 Data 字段菜单需要真实的搜索索引信息；
      // 兼容层不能把它固定成空数组。
      expect(schemaJson.tables[0].searchIndexes).toEqual([
        { indexDescriptor: "search_text", searchField: "text", filterFields: ["done"] },
      ]);
      expect(schemaJson.tables[0].vectorIndexes).toEqual([]);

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
      const id = (await runtime.runMutation("notes:add", { text: "alpha" }))
        .result as string;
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

      // 官方数值 / 时间过滤器的 “is between” 是闭区间，两个边界都包含。
      const between = await runtime.runQuery(
        "_system/frontend/paginatedTableDocuments",
        {
          paginationOpts: { numItems: 10, cursor: "0" },
          table: "notes",
          filters: btoa(
            JSON.stringify({
              order: "asc",
              clauses: [
                {
                  field: "_creationTime",
                  op: "between",
                  value: [0, Number.MAX_SAFE_INTEGER],
                },
              ],
            }),
          ),
        },
        { allowSystem: true },
      );
      expect((between.result as { page: unknown[] }).page).toHaveLength(2);

      // “is type” / “is not type” 必须按值的真实类型命中；`_id` 视为 id。
      const stringType = await runtime.runQuery(
        "_system/frontend/paginatedTableDocuments",
        {
          paginationOpts: { numItems: 10, cursor: "0" },
          table: "notes",
          filters: btoa(
            JSON.stringify({
              order: "asc",
              clauses: [{ field: "text", op: "type", value: "string" }],
            }),
          ),
        },
        { allowSystem: true },
      );
      expect((stringType.result as { page: unknown[] }).page).toHaveLength(2);

      const idType = await runtime.runQuery(
        "_system/frontend/paginatedTableDocuments",
        {
          paginationOpts: { numItems: 10, cursor: "0" },
          table: "notes",
          filters: btoa(
            JSON.stringify({
              order: "asc",
              clauses: [{ field: "_id", op: "type", value: "id" }],
            }),
          ),
        },
        { allowSystem: true },
      );
      expect((idType.result as { page: unknown[] }).page).toHaveLength(2);

      const notNumber = await runtime.runQuery(
        "_system/frontend/paginatedTableDocuments",
        {
          paginationOpts: { numItems: 10, cursor: "0" },
          table: "notes",
          filters: btoa(
            JSON.stringify({
              order: "asc",
              clauses: [{ field: "done", op: "notType", value: "number" }],
            }),
          ),
        },
        { allowSystem: true },
      );
      expect((notNumber.result as { page: unknown[] }).page).toHaveLength(2);

      // 索引排序必须在分页之前作用于全表，而不是只重排当前页。
      const byTextPage = await runtime.runQuery(
        "_system/frontend/paginatedTableDocuments",
        {
          paginationOpts: { numItems: 1, cursor: "0" },
          table: "notes",
          index: "by_text",
          filters: null,
          componentId: null,
        },
        { allowSystem: true },
      );
      expect((byTextPage.result as { page: Array<{ text: string }> }).page).toEqual([
        expect.objectContaining({ text: "beta" }),
      ]);
      expect((byTextPage.result as { continueCursor: string }).continueCursor).toBe("1");

      const byTextAsc = await runtime.runQuery(
        "_system/frontend/paginatedTableDocuments",
        {
          paginationOpts: { numItems: 10, cursor: "0" },
          table: "notes",
          index: "by_text",
          filters: btoa(JSON.stringify({ order: "asc" })),
          componentId: null,
        },
        { allowSystem: true },
      );
      expect((byTextAsc.result as { page: Array<{ text: string }> }).page).toEqual([
        expect.objectContaining({ text: "alpha" }),
        expect.objectContaining({ text: "beta" }),
      ]);

      // 列头显式排序覆盖索引排序。
      const explicitSort = await runtime.runQuery(
        "_system/frontend/paginatedTableDocuments",
        {
          paginationOpts: { numItems: 10, cursor: "0" },
          table: "notes",
          index: "by_creation_time",
          sortField: "text",
          filters: btoa(JSON.stringify({ order: "asc" })),
          componentId: null,
        },
        { allowSystem: true },
      );
      expect((explicitSort.result as { page: Array<{ text: string }> }).page).toEqual([
        expect.objectContaining({ text: "alpha" }),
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

  test("scheduled_job_lag / function_concurrency 返回稳定空数据", async () => {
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

  /**
   * 回归：`latency_percentiles` 曾落到 `app_metrics/*` 兜底返回 `[]`，
   * dashboard 前端把它转成空 Map 后执行 `n.get([...n.keys()][0]).entries()`，
   * `s[0]` 是 undefined，直接抛
   * `TypeError: Cannot read properties of undefined (reading 'entries')`。
   *
   * 这里锁死两条契约：
   * 1. 即使窗口内没有任何调用，也必须返回请求的每个 percentile 键；
   * 2. 序列长度等于 num_buckets，元素是 `[时间戳, 数值|null]`。
   */
  test("latency_percentiles 即使无数据也返回完整 percentile 键", async () => {
    const { runtime, db } = setup();
    try {
      const api = createHttpApi(runtime, { adminToken: "secret" });
      // 窗口右端取「现在 + 60s」：分桶是左闭右开，若 end 恰好等于当前秒，
      // 刚刚写入的日志会落在窗口外，导致断言随机失败。
      const window = {
        start: { secs_since_epoch: Math.floor(Date.now() / 1000) - 3600 },
        end: { secs_since_epoch: Math.floor(Date.now() / 1000) + 60 },
        num_buckets: 60,
      };
      const call = (query: string) =>
        api(
          new Request(`http://localhost/api/app_metrics/latency_percentiles?${query}`, {
            headers: { authorization: "Convex secret" },
          }),
        );

      // 1) 空窗口：必须仍然返回 4 个键，且每个序列 60 个桶。
      const empty = await call(
        `path=notes:list&udfType=Query&percentiles=${encodeURIComponent(
          JSON.stringify([50, 90, 95, 99]),
        )}&window=${encodeURIComponent(JSON.stringify(window))}`,
      );
      expect(empty.status).toBe(200);
      const emptyBody = (await empty.json()) as Array<
        [number, Array<[Record<string, number>, number | null]>]
      >;
      expect(emptyBody.map(([p]) => p)).toEqual([50, 90, 95, 99]);
      for (const [, series] of emptyBody) {
        expect(series).toHaveLength(60);
        // 空桶用 null 表示「无样本」，而不是伪造的 0ms。
        expect(series.every(([, value]) => value === null)).toBe(true);
        expect(series[0]![0]).toMatchObject({
          secs_since_epoch: expect.any(Number),
          nanos_since_epoch: expect.any(Number),
        });
      }

      // 2) 有调用：最后一个桶应包含真实耗时（毫秒）。
      await runtime.runPublicQuery("notes:list", {});
      const filled = await call(
        `path=notes:list&udfType=Query&percentiles=${encodeURIComponent(
          JSON.stringify([50]),
        )}&window=${encodeURIComponent(JSON.stringify(window))}`,
      );
      const filledBody = (await filled.json()) as Array<
        [number, Array<[Record<string, number>, number | null]>]
      >;
      expect(filledBody).toHaveLength(1);
      const values = filledBody[0]![1]
        .map(([, value]) => value)
        .filter((value): value is number => value !== null);
      expect(values).toHaveLength(1);
      // 接口单位是秒（前端乘 1000 后才是毫秒），所以真实耗时必然 < 1s。
      expect(values[0]).toBeGreaterThanOrEqual(0);
      expect(values[0]).toBeLessThan(60);
    } finally {
      db.close();
    }
  });

  test("udf_rate / cache_hit_percentage / top_k 返回可被前端 Map 化的结构", async () => {
    const { runtime, db } = setup();
    try {
      await runtime.runPublicQuery("notes:list", {});
      const api = createHttpApi(runtime, { adminToken: "secret" });
      // 同上：end 留出 60s 余量，避免刚写入的日志被左闭右开区间排除。
      const window = JSON.stringify({
        start: { secs_since_epoch: Math.floor(Date.now() / 1000) - 3600 },
        end: { secs_since_epoch: Math.floor(Date.now() / 1000) + 60 },
        num_buckets: 60,
      });
      const get = (endpoint: string, extra = "") =>
        api(
          new Request(
            `http://localhost/api/app_metrics/${endpoint}?path=notes:list&udfType=Query&window=${encodeURIComponent(window)}${extra}`,
            { headers: { authorization: "Convex secret" } },
          ),
        );

      // udf_rate 的指标是「每秒速率」，调用次数 / 桶时长。
      const rate = (await (await get("udf_rate", "&metric=invocations")).json()) as Array<
        [Record<string, number>, number]
      >;
      expect(rate).toHaveLength(60);
      // 桶时长由相邻时间戳推导，不硬编码，避免窗口留了余量后算错。
      const bucketSeconds =
        (rate[1]?.[0].secs_since_epoch ?? 0) - (rate[0]?.[0].secs_since_epoch ?? 0);
      expect(bucketSeconds).toBeGreaterThan(0);
      const totalCalls = rate.reduce((sum, [, value]) => sum + value * bucketSeconds, 0);
      expect(Math.round(totalCalls)).toBe(1);

      // 错误序列在成功调用下应全 0。
      const errors = (await (await get("udf_rate", "&metric=errors")).json()) as Array<
        [Record<string, number>, number]
      >;
      expect(errors.every(([, value]) => value === 0)).toBe(true);

      const cache = (await (await get("cache_hit_percentage")).json()) as unknown[];
      expect(cache).toHaveLength(60);

      // top_k 是 `[名字, 序列]` 的数组；前端直接 new Map(...)。
      const top = (await (
        await get("function_call_count_top_k", "&k=5")
      ).json()) as Array<[string, Array<[Record<string, number>, number]>]>;
      expect(top.map(([name]) => name)).toEqual(["notes:list"]);
      expect(top[0]![1]).toHaveLength(60);

      // subscription_invalidations_top_k 语义上是「表名排行」，而执行日志里
      // 没有表变更信息；必须返回空数组（前端有空值保护），不能拿函数名冒充。
      const invalidations = (await (
        await get("subscription_invalidations_top_k", "&k=5")
      ).json()) as unknown[];
      expect(invalidations).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("app_metrics 指标接口仍然要求系统鉴权", async () => {
    const { runtime, db } = setup();
    try {
      const api = createHttpApi(runtime, { adminToken: "secret" });
      for (const endpoint of [
        "latency_percentiles",
        "udf_rate",
        "cache_hit_percentage",
        "function_call_count_top_k",
      ]) {
        const response = await api(
          new Request(`http://localhost/api/app_metrics/${endpoint}`),
        );
        expect(response.status).toBe(403);
      }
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
      expect(
        parsed.tables.map((table: { tableName: string }) => table.tableName),
      ).toEqual(["items"]);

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
      expect(Object.values(batch[0]!.result as Record<string, string>)).toEqual([
        "items",
      ]);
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
      const documents = (page.result as { page: Array<{ _id: string; text: string }> })
        .page;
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

  test("/api/shapes2 的 Float64 必须带 float64Range", async () => {
    // dashboard 用 zod 的 discriminatedUnion 严格校验 Shape；Float64 的
    // float64Range 是必填字段，缺失会让整份响应解析失败、Schema 页显示
    // “Couldn't load the schema.”。这里锁死该契约，防止回归。
    const { runtime, db } = setup();
    try {
      const api = createHttpApi(runtime, { adminToken: "secret" });
      const response = await api(
        new Request("http://localhost/api/shapes2", {
          headers: { authorization: "Convex secret" },
        }),
      );
      const shapes = (await response.json()) as Record<string, any>;

      /** 递归收集所有 Float64 Shape，确认都带 float64Range。 */
      const float64s: Array<Record<string, unknown>> = [];
      const walk = (shape: any): void => {
        if (!shape || typeof shape !== "object") return;
        if (shape.type === "Float64") float64s.push(shape);
        if (Array.isArray(shape.fields)) shape.fields.forEach((f: any) => walk(f.shape));
        if (shape.shape) walk(shape.shape);
        if (Array.isArray(shape.shapes)) shape.shapes.forEach(walk);
        if (shape.keyShape) walk(shape.keyShape);
        if (shape.valueShape?.shape) walk(shape.valueShape.shape);
      };
      Object.values(shapes).forEach(walk);

      expect(float64s.length).toBeGreaterThan(0);
      for (const shape of float64s) {
        expect(shape).toHaveProperty("float64Range");
        expect(typeof shape.float64Range).toBe("object");
      }

      // 系统字段 `_creationTime` 也是 Float64，同样要带 float64Range。
      const notesFields = shapes.notes.fields as Array<{ fieldName: string; shape: any }>;
      const creationTime = notesFields.find((f) => f.fieldName === "_creationTime");
      expect(creationTime?.shape).toEqual({ type: "Float64", float64Range: {} });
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
      expect((await api(new Request("http://localhost/api/json_schemas"))).status).toBe(
        403,
      );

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

/**
 * 用 bun:sqlite 模拟 D1 的异步 prepare/bind/run/first/all。
 *
 * 生产环境 `VULTRO_DOCSTORE=d1`（play 的默认值）走的是
 * `D1AsyncTransaction`：它的 `patch / replace / delete / take` 全部返回
 * Promise。系统 UDF 如果漏掉 `await`，写入会在事务提交之后才执行，
 * 表现为「dashboard 显示保存成功，但数据没有变化」。
 */
function createFakeD1(): D1DatabaseLike {
  const db = new Database(":memory:");
  return {
    prepare(sql: string): D1PreparedStatementLike {
      let params: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          params = values;
          return statement;
        },
        async first<T>() {
          return (db.query(sql).get(...(params as never[])) ?? null) as T | null;
        },
        async all<T>() {
          return { results: db.query(sql).all(...(params as never[])) as T[] };
        },
        async run() {
          db.run(sql, ...(params as never[]));
          return { success: true };
        },
      };
      return statement;
    },
  };
}

/**
 * D1 异步事务下的系统 UDF 写路径回归测试。
 *
 * 这些用例专门防止 `system.ts` 里漏 `await`：同步 SQLite 事务的写方法是
 * 同步的，漏 `await` 也能通过；只有异步 D1 事务会暴露问题，因此必须单独
 * 用 `backend: "d1"` 覆盖。
 */
describe("D1 异步事务下的 dashboard 写操作", () => {
  function setupD1() {
    const sqlite = new Database(":memory:");
    const sql = createSqlExecutorFromQueryable({
      query: (text: string) => sqlite.query(text),
      run: (text: string, ...params) => sqlite.run(text, ...(params as never[])),
    });
    const runtime = new Runtime({
      docStore: sqliteStore(),
      sql,
      schema,
      modules,
      backend: "d1",
      d1: createFakeD1(),
    });
    return { runtime, sqlite };
  }

  /** 直接读回文档，确认写入真的落库，而不是只返回 success。 */
  async function readNote(runtime: Runtime, id: string) {
    const byId = await runtime.runQuery(
      "_system/frontend/getById:default",
      { id },
      { allowSystem: true },
    );
    return byId.result as {
      _id: string;
      _creationTime: number;
      text: string;
      done: boolean;
    } | null;
  }

  test("patchDocumentsFields 真的写回 D1", async () => {
    const { runtime, sqlite } = setupD1();
    try {
      await runtime.loadBackends();
      const id = (await runtime.runMutation("notes:add", { text: "alpha" }))
        .result as string;

      const result = await runtime.runMutation(
        "_system/frontend/patchDocumentsFields",
        { table: "notes", ids: [id], fields: { done: true }, componentId: null },
        { allowSystem: true },
      );
      expect(result.result).toEqual({ success: true });
      // 关键断言：patch 必须已经提交，重新查询能看到新值。
      expect(await readNote(runtime, id)).toMatchObject({ text: "alpha", done: true });
    } finally {
      sqlite.close();
    }
  });

  test("replaceDocument 接受 dashboard 传来的系统字段", async () => {
    const { runtime, sqlite } = setupD1();
    try {
      await runtime.loadBackends();
      const id = (await runtime.runMutation("notes:add", { text: "alpha" }))
        .result as string;
      const original = (await readNote(runtime, id))!;

      // 官方 dashboard 的编辑面板会把整条文档（含 _id / _creationTime）回传，
      // 必须忽略系统字段而不是抛 "Cannot replace system fields"。
      const result = await runtime.runMutation(
        "_system/frontend/replaceDocument",
        {
          id,
          document: {
            _id: id,
            _creationTime: original._creationTime,
            text: "edited",
            done: false,
          },
          componentId: null,
        },
        { allowSystem: true },
      );
      expect(result.result).toEqual({ success: true });
      expect(await readNote(runtime, id)).toMatchObject({
        _id: id,
        _creationTime: original._creationTime,
        text: "edited",
      });
    } finally {
      sqlite.close();
    }
  });

  test("deleteDocuments / clearTablePage 真的删除文档", async () => {
    const { runtime, sqlite } = setupD1();
    try {
      await runtime.loadBackends();
      const first = (await runtime.runMutation("notes:add", { text: "one" }))
        .result as string;
      await runtime.runMutation("notes:add", { text: "two" });

      await runtime.runMutation(
        "_system/frontend/deleteDocuments",
        { toDelete: [{ tableName: "notes", id: first }], componentId: null },
        { allowSystem: true },
      );
      expect(await readNote(runtime, first)).toBeNull();

      const cleared = await runtime.runMutation(
        "_system/frontend/clearTablePage",
        { tableName: "notes", componentId: null },
        { allowSystem: true },
      );
      expect(cleared.result).toMatchObject({ deleted: 1 });

      const page = await runtime.runQuery(
        "_system/frontend/paginatedTableDocuments",
        {
          table: "notes",
          paginationOpts: { numItems: 10, cursor: "0" },
          componentId: null,
        },
        { allowSystem: true },
      );
      expect((page.result as { page: unknown[] }).page).toHaveLength(0);
    } finally {
      sqlite.close();
    }
  });
});

describe("双斜杠路径兼容", () => {
  /**
   * 官方 dashboard 用字符串拼接请求地址：`deploymentUrl + "/api/shapes2"`。
   * 用户在登录框里填带尾斜杠的 URL（`http://localhost:8787/`）时，请求会变成
   * `//api/shapes2`。Hono 按字面匹配会 404，Vite 会 307 重定向并丢掉 CORS 头，
   * 最终表现为 “blocked by CORS policy”。这里锁死规范化行为。
   */
  test("重复起始斜杠会被规范化，路由与 CORS 均正常", async () => {
    const { runtime, db } = setup();
    try {
      const api = createHttpApi(runtime, { adminToken: "secret" });
      const auth = { authorization: "Convex secret" };

      for (const path of [
        "//api/shapes2",
        "///api/shapes2",
        "//api/json_schemas",
        "//api/usage",
        "//health",
      ]) {
        const response = await api(
          new Request(`http://localhost${path}`, { headers: auth }),
        );
        expect(response.status).toBe(200);
        // 规范化后的请求仍然要带 CORS 头，否则浏览器预检会失败。
        expect(response.headers.get("access-control-allow-origin")).toBe("*");
      }

      // 预检也必须成功（修复前 Vite 会对双斜杠返回 405）。
      const preflight = await api(
        new Request("http://localhost//api/shapes2", {
          method: "OPTIONS",
          headers: {
            origin: "https://dashboard-embedded.convex.dev",
            "access-control-request-method": "GET",
            "access-control-request-headers": "authorization",
          },
        }),
      );
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    } finally {
      db.close();
    }
  });
});

describe("本机信任来源", () => {
  /**
   * 回归：不能用请求的 hostname 判断「是否本机」。
   *
   * 修复前 `isSystemRequest` 在没配 adminToken 时回退到
   * `isLocalHost(new URL(request.url).hostname)`，而 hostname 来自可伪造的
   * Host 头。已实测：从外部地址发 `Host: localhost` 请求
   * `/api/json_schemas` 会返回 200（正常请求是 403）。
   *
   * 修复后信任只能由平台层通过 `HttpApi(request, { local })` 显式给出。
   */
  test("未配置 adminToken 时，伪造 Host 不能拿到系统接口", async () => {
    const { runtime, db } = setup();
    try {
      const api = createHttpApi(runtime);
      const forged = new Request("http://localhost/api/json_schemas", {
        headers: { authorization: "Convex anything" },
      });
      // 未声明 local：即使 Host 是 localhost 也必须拒绝。
      expect((await api(forged)).status).toBe(403);

      // 平台层明确声明来自本机时才放行。
      expect((await api(forged, { local: true })).status).toBe(200);
    } finally {
      db.close();
    }
  });

  function activeJobs(runtime: Runtime) {
    return runtime
      .listAllScheduledJobs({ limit: 10 })
      .jobs.filter((job) => job.state === "pending" || job.state === "running");
  }

  test("Custom query 执行预构建 query", async () => {
    const { runtime, db } = setup();
    try {
      await runtime.runMutation("notes:add", { text: "alpha" });
      await runtime.runMutation("notes:add", { text: "beta" });
      const result = await runtime.runMutation(
        "_system/frontend/runCustomQuery:default",
        { path: "notes:listUpper", args: {} },
        { allowSystem: true },
      );
      expect((result.result as { value: unknown }).value).toEqual({
        texts: ["ALPHA", "BETA"],
        first: "alpha",
      });

      // mutation 也不能借 Custom Query 入口执行。
      await expect(
        runtime.runMutation(
          "_system/frontend/runCustomQuery:default",
          { path: "notes:add", args: { text: "nope" } },
          { allowSystem: true },
        ),
      ).rejects.toThrow(/mutation|query/);

      await expect(
        runtime.runMutation(
          "_system/frontend/runCustomQuery:default",
          { source: "return 1" },
          { allowSystem: true },
        ),
      ).rejects.toThrow(/source execution is disabled/);
    } finally {
      db.close();
    }
  });

  test("集成配置 UDF 可以保存并读取", async () => {
    const { runtime, db } = setup();
    try {
      await runtime.runMutation(
        "_system/frontend/dashboardIntegrations:set",
        {
          kind: "sentry",
          name: "Sentry",
          config: {
            dsn: "https://sentry.example/1",
            tags: '{"env":"test"}',
          },
        },
        { allowSystem: true },
      );
      const listed = await runtime.runQuery(
        "_system/frontend/dashboardIntegrations:default",
        {},
        { allowSystem: true },
      );
      expect(listed.result).toEqual([
        expect.objectContaining({
          kind: "sentry",
          name: "Sentry",
          endpoint: "https://sentry.example/1",
          config: {
            dsn: "https://sentry.example/1",
            tags: '{"env":"test"}',
          },
        }),
      ]);
    } finally {
      db.close();
    }
  });

  test("环境变量 UDF 可以保存并读取", async () => {
    const { runtime, db } = setup();
    try {
      await runtime.runMutation(
        "_system/frontend/listEnvironmentVariables:set",
        {
          variables: [
            { name: "B_VAR", value: "2" },
            { name: "A_VAR", value: "1" },
            { name: "", value: "ignored" },
          ],
        },
        { allowSystem: true },
      );
      const listed = await runtime.runQuery(
        "_system/frontend/listEnvironmentVariables:default",
        {},
        { allowSystem: true },
      );
      expect(listed.result).toEqual([
        { name: "A_VAR", value: "1" },
        { name: "B_VAR", value: "2" },
      ]);
    } finally {
      db.close();
    }
  });

  test("scheduler UDF 可以排队、取消单条与取消全部", async () => {
    const { runtime, db } = setup();
    try {
      const scheduled = await runtime.runMutation(
        "_system/frontend/scheduler:schedule",
        {
          path: "notes:add",
          args: { text: "from dashboard" },
          runAt: Date.now() + 60_000,
        },
        { allowSystem: true },
      );
      const jobId = (scheduled.result as { jobId: string }).jobId;
      expect(typeof jobId).toBe("string");
      expect(runtime.listAllScheduledJobs({ limit: 10 }).jobs).toHaveLength(1);

      await runtime.runMutation(
        "_system/frontend/scheduler:cancel",
        { jobId },
        { allowSystem: true },
      );
      expect(activeJobs(runtime)).toHaveLength(0);

      await runtime.runMutation(
        "_system/frontend/scheduler:schedule",
        {
          path: "notes:add",
          args: { text: "one" },
          runAt: Date.now() + 60_000,
        },
        { allowSystem: true },
      );
      await runtime.runMutation(
        "_system/frontend/scheduler:schedule",
        {
          path: "notes:add",
          args: { text: "two" },
          runAt: Date.now() + 120_000,
        },
        { allowSystem: true },
      );
      const cancelled = await runtime.runMutation(
        "_system/frontend/scheduler:cancelAll",
        {},
        { allowSystem: true },
      );
      expect(cancelled.result).toEqual({ cancelled: 2 });
      expect(activeJobs(runtime)).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("文件存储 UDF 支持生成上传地址、列出与删除", async () => {
    const { runtime, db } = setup();
    try {
      const uploadUrl = await runtime.runMutation(
        "_system/frontend/fileStorageV2:generateUploadUrl",
        {},
        { allowSystem: true },
      );
      expect(typeof uploadUrl.result).toBe("string");
      expect(uploadUrl.result as string).toContain("/_storage/upload");

      const storageId = await runtime.storage.store(
        new TextEncoder().encode("hello from dashboard"),
        { contentType: "text/plain" },
      );
      const listed = await runtime.runQuery(
        "_system/frontend/fileStorageV2:fileMetadata",
        { paginationOpts: { numItems: 10, cursor: "0" } },
        { allowSystem: true },
      );
      const page = listed.result as { page: Array<{ _id: string; size: number }> };
      expect(page.page).toEqual([expect.objectContaining({ _id: storageId, size: 20 })]);

      const removed = await runtime.runMutation(
        "_system/frontend/fileStorageV2:deleteFiles",
        { storageIds: [storageId, "missing-id"] },
        { allowSystem: true },
      );
      expect(removed.result).toEqual({ deleted: 1, missing: ["missing-id"] });
      expect(runtime.storage.getMetadata(storageId)).toBeNull();
    } finally {
      db.close();
    }
  });

  test("平台设置接口同样不信任伪造的 Host", async () => {
    const { runtime, db } = setup();
    try {
      const api = createHttpApi(runtime);
      const forged = new Request("http://localhost/list_usage_limits");
      expect((await api(forged)).status).toBe(403);
      expect((await api(forged, { local: true })).status).toBe(200);
    } finally {
      db.close();
    }
  });
});
