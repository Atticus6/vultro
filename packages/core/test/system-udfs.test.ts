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

describe("_system/frontend compatibility layer", () => {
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
      // The official dashboard's schema graph and data field menu need the real
      // search index information; the compatibility layer must not hardcode an
      // empty array here.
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

  test("pagination / filtering / document reads and writes", async () => {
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

      // The official numeric / time filter's "is between" is a closed interval that
      // includes both bounds.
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

      // "is type" / "is not type" must match on the value's real type; `_id` counts
      // as id.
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

      // Index ordering applies to the whole table before pagination, never just to
      // the current page.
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

      // An explicit column-header sort overrides the index ordering.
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

  test("a regular client cannot call system UDFs", async () => {
    const { runtime, db } = setup();
    try {
      await expect(
        runtime.runPublicQuery("_system/frontend/getVersion:default", {}),
      ).rejects.toThrow("internal");
    } finally {
      db.close();
    }
  });

  test("over HTTP only the Convex admin key can call system UDFs", async () => {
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

      // Convex UDF errors use HTTP 560.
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

describe("Schedules / History system UDFs", () => {
  test("paginatedScheduledJobs maps scheduler data", async () => {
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

  test("listCronJobs maps cron data", async () => {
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

  test("paginatedDeploymentEvents maps document change history", async () => {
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

describe("official dashboard app_metrics", () => {
  test("stream_function_logs returns execution logs and supports a cursor", async () => {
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

  test("scheduled_job_lag / function_concurrency return stable empty data", async () => {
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
   * Regression: `latency_percentiles` once fell through to the `app_metrics/*`
   * catch-all that returns `[]`; the dashboard frontend turned that into an empty
   * Map and then ran `n.get([...n.keys()][0]).entries()`, where `s[0]` is
   * undefined, throwing
   * `TypeError: Cannot read properties of undefined (reading 'entries')`.
   *
   * Two contracts are pinned down here:
   * 1. every requested percentile key must be returned even when the window holds
   *    no calls at all;
   * 2. each series length equals num_buckets and the elements are
   *    `[timestamp, value|null]`.
   */
  test("latency_percentiles returns every percentile key even without data", async () => {
    const { runtime, db } = setup();
    try {
      const api = createHttpApi(runtime, { adminToken: "secret" });
      // The window's right edge is "now + 60s": buckets are half-open, so if end were
      // exactly the current second a just-written log would fall outside the window
      // and make the assertion flaky.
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

      // 1) Empty window: all 4 keys are still returned, each series with 60 buckets.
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
        // An empty bucket uses null for "no samples" rather than a fake 0ms.
        expect(series.every(([, value]) => value === null)).toBe(true);
        expect(series[0]![0]).toMatchObject({
          secs_since_epoch: expect.any(Number),
          nanos_since_epoch: expect.any(Number),
        });
      }

      // 2) With a call: the last bucket holds the real duration in milliseconds.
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
      // The endpoint's unit is seconds (the frontend multiplies by 1000 to get
      // milliseconds), so the real duration is necessarily < 1s.
      expect(values[0]).toBeGreaterThanOrEqual(0);
      expect(values[0]).toBeLessThan(60);
    } finally {
      db.close();
    }
  });

  test("udf_rate / cache_hit_percentage / top_k return structures the frontend can turn into a Map", async () => {
    const { runtime, db } = setup();
    try {
      await runtime.runPublicQuery("notes:list", {});
      const api = createHttpApi(runtime, { adminToken: "secret" });
      // Same as above: end leaves 60s of slack so a just-written log is not excluded
      // by the half-open interval.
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

      // The udf_rate metric is a per-second rate: call count / bucket duration.
      const rate = (await (await get("udf_rate", "&metric=invocations")).json()) as Array<
        [Record<string, number>, number]
      >;
      expect(rate).toHaveLength(60);
      // The bucket duration comes from adjacent timestamps instead of a hardcoded
      // constant, which would be wrong once the window has slack.
      const bucketSeconds =
        (rate[1]?.[0].secs_since_epoch ?? 0) - (rate[0]?.[0].secs_since_epoch ?? 0);
      expect(bucketSeconds).toBeGreaterThan(0);
      const totalCalls = rate.reduce((sum, [, value]) => sum + value * bucketSeconds, 0);
      expect(Math.round(totalCalls)).toBe(1);

      // The error series must be all zeros when every call succeeds.
      const errors = (await (await get("udf_rate", "&metric=errors")).json()) as Array<
        [Record<string, number>, number]
      >;
      expect(errors.every(([, value]) => value === 0)).toBe(true);

      const cache = (await (await get("cache_hit_percentage")).json()) as unknown[];
      expect(cache).toHaveLength(60);

      // top_k is an array of `[name, series]`; the frontend feeds it straight into
      // new Map(...).
      const top = (await (
        await get("function_call_count_top_k", "&k=5")
      ).json()) as Array<[string, Array<[Record<string, number>, number]>]>;
      expect(top.map(([name]) => name)).toEqual(["notes:list"]);
      expect(top[0]![1]).toHaveLength(60);

      // subscription_invalidations_top_k means "a ranking of table names", but
      // execution logs carry no table-change information; it must return an empty
      // array (the frontend guards against empty values) rather than pass function
      // names off as tables.
      const invalidations = (await (
        await get("subscription_invalidations_top_k", "&k=5")
      ).json()) as unknown[];
      expect(invalidations).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("the app_metrics endpoints still require system auth", async () => {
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

describe("official dashboard component data routes", () => {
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

  test("getTableMapping / getSchemas return component tables by componentId", async () => {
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

      // Batched queries over the WebSocket must use the same component routing.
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

  test("addDocument / paginatedTableDocuments / getById write and read component tables", async () => {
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

      // The app's notes table must not see component documents.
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

  test("/api/shapes2 returns component Shapes and checks admin rights", async () => {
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

  test("/api/shapes2 Float64 shapes must carry float64Range", async () => {
    // The dashboard validates Shapes strictly with zod's discriminatedUnion, and
    // Float64's float64Range is a required field: dropping it fails the whole
    // response parse and the Schema page shows "Couldn't load the schema.". This
    // contract is pinned down here to prevent a regression.
    const { runtime, db } = setup();
    try {
      const api = createHttpApi(runtime, { adminToken: "secret" });
      const response = await api(
        new Request("http://localhost/api/shapes2", {
          headers: { authorization: "Convex secret" },
        }),
      );
      const shapes = (await response.json()) as Record<string, any>;

      /** Recursively collects every Float64 Shape and checks it carries float64Range. */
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

      // The system field `_creationTime` is a Float64 too and needs float64Range as well.
      const notesFields = shapes.notes.fields as Array<{ fieldName: string; shape: any }>;
      const creationTime = notesFields.find((f) => f.fieldName === "_creationTime");
      expect(creationTime?.shape).toEqual({ type: "Float64", float64Range: {} });
    } finally {
      db.close();
    }
  });
});

describe("official dashboard json_schemas", () => {
  test("returns table structures per component and rejects unauthorized callers", async () => {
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

describe("official dashboard settings / integration platform API", () => {
  test("usage limits / integration endpoints return stable empty data", async () => {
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
 * Fakes D1's asynchronous prepare/bind/run/first/all with bun:sqlite.
 *
 * In production `VULTRO_DOCSTORE=d1` (the play default) goes through
 * `D1AsyncTransaction`, whose `patch / replace / delete / take` all return a
 * Promise. If a system UDF forgets `await`, the write runs only after the
 * transaction has been committed, which looks like "the dashboard says saved but
 * the data did not change".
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
 * Regression tests for the system UDF write path under a D1 async transaction.
 *
 * These cases exist to catch a missing `await` in `system.ts`: the write methods of
 * a synchronous SQLite transaction are synchronous, so a missing `await` still
 * passes; only an async D1 transaction exposes the problem, hence the separate
 * `backend: "d1"` coverage.
 */
describe("dashboard writes under a D1 async transaction", () => {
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

  /** Reads the document back to prove the write landed, not merely returned success. */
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

  test("patchDocumentsFields really writes back to D1", async () => {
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
      // Key assertion: the patch is already committed, so a fresh query sees the new
      // value.
      expect(await readNote(runtime, id)).toMatchObject({ text: "alpha", done: true });
    } finally {
      sqlite.close();
    }
  });

  test("replaceDocument accepts the system fields the dashboard sends", async () => {
    const { runtime, sqlite } = setupD1();
    try {
      await runtime.loadBackends();
      const id = (await runtime.runMutation("notes:add", { text: "alpha" }))
        .result as string;
      const original = (await readNote(runtime, id))!;

      // The official dashboard's edit panel sends the whole document back (including
      // _id / _creationTime), so they must be ignored rather than throwing
      // "Cannot replace system fields".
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

  test("deleteDocuments / clearTablePage really delete documents", async () => {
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

describe("double-slash path compatibility", () => {
  /**
   * The official dashboard concatenates request URLs as
   * `deploymentUrl + "/api/shapes2"`. When the user types a URL with a trailing
   * slash in the sign-in box (`http://localhost:8787/`), the request becomes
   * `//api/shapes2`. Hono matches literally and returns 404, Vite answers 307 and
   * drops the CORS headers, which surfaces as "blocked by CORS policy". The
   * normalization is pinned down here.
   */
  test("repeated leading slashes are normalized, with working routing and CORS", async () => {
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
        // The normalized request still needs CORS headers, otherwise the browser
        // preflight fails.
        expect(response.headers.get("access-control-allow-origin")).toBe("*");
      }

      // The preflight must succeed too (before the fix, Vite answered 405 for double
      // slashes).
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

describe("local trust origin", () => {
  /**
   * Regression: a request's hostname must never decide whether it is local.
   *
   * Before the fix, `isSystemRequest` fell back to
   * `isLocalHost(new URL(request.url).hostname)` when no adminToken was configured,
   * and the hostname comes from the forgeable Host header. It was measured: sending
   * `Host: localhost` from an external address to `/api/json_schemas` returned 200
   * (a normal request gets 403).
   *
   * After the fix, trust can only be stated explicitly by the platform layer through
   * `HttpApi(request, { local })`.
   */
  test("a forged Host cannot reach system endpoints without an adminToken", async () => {
    const { runtime, db } = setup();
    try {
      const api = createHttpApi(runtime);
      const forged = new Request("http://localhost/api/json_schemas", {
        headers: { authorization: "Convex anything" },
      });
      // No local flag: it must be rejected even though Host is localhost.
      expect((await api(forged)).status).toBe(403);

      // It only passes when the platform layer explicitly declares it local.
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

  test("Custom query executes prebuilt queries", async () => {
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

      // A mutation must not sneak in through the Custom Query entry either.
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

  test("the integration config UDFs save and read", async () => {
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

  test("the environment variable UDFs save and read", async () => {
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

  test("the scheduler UDFs queue, cancel one and cancel all", async () => {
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

  test("the file storage UDFs generate upload URLs, list and delete", async () => {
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

  test("the platform settings endpoints distrust a forged Host as well", async () => {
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
