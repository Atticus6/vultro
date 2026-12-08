import { describe, expect, test } from "bun:test";
import {
  cronJobs,
  defineSchema,
  defineTable,
  makeFunctionReference,
} from "convex/server";
import { v } from "convex/values";
import {
  action,
  createHttpApi,
  makeComponentFunctionReference,
  mutation,
  query,
  resolveFunctionReference,
} from "../src/index.ts";
import { createTestRuntime } from "./helpers.ts";

const appSchema = defineSchema({
  items: defineTable({ value: v.string() }),
});

const appModules = {
  items: {
    add: mutation({
      args: { value: v.string() },
      handler: async (ctx: any, args: { value: string }) =>
        ctx.db.insert("items", { value: args.value }),
    }),
    list: query({
      args: {},
      handler: async (ctx: any) => ctx.db.query("items").collect(),
    }),
  },
};

const componentSchema = defineSchema({
  items: defineTable({ text: v.string() }),
});

const componentModules = {
  items: {
    add: mutation({
      args: { text: v.string() },
      handler: async (ctx: any, args: { text: string }) =>
        ctx.db.insert("items", { text: args.text }),
    }),
    patch: mutation({
      args: { id: v.string(), text: v.string() },
      handler: async (ctx: any, args: { id: string; text: string }) => {
        await ctx.db.patch(args.id, { text: args.text });
        return args.id;
      },
    }),
    addThenThrow: mutation({
      args: { text: v.string() },
      handler: async (ctx: any, args: { text: string }) => {
        await ctx.db.insert("items", { text: args.text });
        throw new Error("component boom");
      },
    }),
    list: query({
      args: {},
      handler: async (ctx: any) => ctx.db.query("items").collect(),
    }),
    get: query({
      args: { id: v.string() },
      handler: async (ctx: any, args: { id: string }) => ctx.db.get(args.id),
    }),
    saveFile: mutation({
      args: { content: v.string() },
      handler: async (ctx: any, args: { content: string }) =>
        ctx.storage.store(new Blob([args.content], { type: "text/plain" })),
    }),
    fileInfo: query({
      args: { storageId: v.string() },
      handler: async (ctx: any, args: { storageId: string }) => ({
        url: await ctx.storage.getUrl(args.storageId),
        metadata: await ctx.storage.getMetadata(args.storageId),
      }),
    }),
    schedule: mutation({
      args: { text: v.string(), delayMs: v.number() },
      handler: async (ctx: any, args: { text: string; delayMs: number }) =>
        ctx.scheduler.runAfter(args.delayMs, "items:add" as never, {
          text: args.text,
        }),
    }),
  },
};

function setup() {
  return createTestRuntime({
    schema: appSchema,
    modules: appModules,
    components: {
      counter: { schema: componentSchema, modules: componentModules },
    },
  });
}

describe("Convex components", () => {
  test("a component has its own table namespace and function registry", async () => {
    const { runtime, db } = setup();
    try {
      expect(runtime.components.has("counter")).toBe(true);
      const appId = (await runtime.runMutation("items:add", { value: "app item" }))
        .result;
      const componentId = (
        await runtime.runComponentMutation("counter", "items:add", {
          text: "component item",
        })
      ).result;
      expect(appId).not.toBe(componentId);

      const appItems = await runtime.runPublicQuery("items:list", {});
      expect(appItems.result).toEqual([expect.objectContaining({ value: "app item" })]);

      const componentItems = await runtime.runComponentQuery("counter", "items:list", {});
      expect(componentItems.result).toEqual([
        expect.objectContaining({ text: "component item" }),
      ]);

      // A component function can read its own document by its own id.
      const byId = await runtime.runComponentQuery("counter", "items:get", {
        id: componentId,
      });
      expect(byId.result).toMatchObject({ text: "component item" });

      // The underlying table name carries the component prefix and the app's tables are
      // untouched.
      expect(runtime.store.findTable("items")).toBeDefined();
      expect(runtime.store.findTable("counter/items")).toBeDefined();
    } finally {
      db.close();
    }
  });

  test("the HTTP API calls a component through componentPath", async () => {
    const { runtime, db } = setup();
    try {
      const api = createHttpApi(runtime);
      const mutationResponse = await api(
        new Request("http://localhost/api/mutation", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            componentPath: "counter",
            path: "items:add",
            args: [{ text: "via http component" }],
          }),
        }),
      );
      expect(mutationResponse.status).toBe(200);

      const queryResponse = await api(
        new Request("http://localhost/api/query", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            componentPath: "counter",
            path: "items:list",
            args: [{}],
          }),
        }),
      );
      const body = (await queryResponse.json()) as {
        status: string;
        value: Array<{ text: string }>;
      };
      expect(body.status).toBe("success");
      expect(body.value).toEqual([
        expect.objectContaining({ text: "via http component" }),
      ]);
    } finally {
      db.close();
    }
  });

  test("the system UDFs see the component list and modules", async () => {
    const { runtime, db } = setup();
    try {
      const components = await runtime.runQuery(
        "_system/frontend/components:list",
        {},
        { allowSystem: true },
      );
      expect(components.result).toEqual([
        expect.objectContaining({ id: "counter", name: "counter" }),
      ]);

      const modules = await runtime.runQuery(
        "_system/frontend/modules:listForAllComponents",
        {},
        { allowSystem: true },
      );
      const result = modules.result as Array<[string | null, Array<[string, any]>]>;
      expect(result.map(([component]) => component)).toEqual([null, "counter"]);
      const componentModules = result.find(([component]) => component === "counter")?.[1];
      expect(componentModules?.[0]?.[0]).toBe("items.js");
      expect(componentModules?.[0]?.[1].functions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "add", udfType: "Mutation" }),
        ]),
      );
    } finally {
      db.close();
    }
  });

  test("an unmounted component returns a clear error", async () => {
    const { runtime, db } = setup();
    try {
      await expect(
        runtime.runComponentQuery("missing", "items:list", {}),
      ).rejects.toThrow('Component "missing" is not mounted');
    } finally {
      db.close();
    }
  });
});

describe("component snapshot", () => {
  test("a snapshot restores both app and component data", async () => {
    const { runtime, db } = setup();
    try {
      await runtime.runMutation("items:add", { value: "app snapshot" });
      await runtime.runComponentMutation("counter", "items:add", {
        text: "component snapshot",
      });
      const snapshot = await runtime.snapshots.create("with component");
      expect(snapshot.documentCount).toBe(2);

      await runtime.runMutation("items:add", { value: "extra app" });
      await runtime.runComponentMutation("counter", "items:add", {
        text: "extra component",
      });

      const result = await runtime.snapshots.restore(snapshot.id);
      expect(result.components).toBe(1);
      expect((await runtime.runPublicQuery("items:list", {})).result).toEqual([
        expect.objectContaining({ value: "app snapshot" }),
      ]);
      expect(
        (await runtime.runComponentQuery("counter", "items:list", {})).result,
      ).toEqual([expect.objectContaining({ text: "component snapshot" })]);
    } finally {
      db.close();
    }
  });
});

describe("component-local storage / scheduler", () => {
  test("file storage is isolated per component and dashboard file URLs carry the component", async () => {
    const { runtime, db } = setup();
    try {
      const appFile = await runtime.storage.store(new TextEncoder().encode("app file"));
      const componentFile = (
        await runtime.runComponentMutation("counter", "items:saveFile", {
          content: "component file",
        })
      ).result as string;

      const component = runtime.components.get("counter")!;
      expect(runtime.storage.count()).toBe(1);
      expect(component.storage.count()).toBe(1);
      expect(await runtime.storage.get(componentFile)).toBeNull();
      expect(await component.storage.get(appFile)).toBeNull();
      expect(component.storage.getUrl(componentFile)).toContain("?component=counter");

      const info = await runtime.runComponentQuery("counter", "items:fileInfo", {
        storageId: componentFile,
      });
      expect(info.result).toMatchObject({
        url: expect.stringContaining("?component=counter"),
        metadata: { size: "component file".length },
      });

      const appCount = await runtime.runQuery(
        "_system/frontend/fileStorageV2:numFiles",
        { componentId: null },
        { allowSystem: true },
      );
      const componentCount = await runtime.runQuery(
        "_system/frontend/fileStorageV2:numFiles",
        { componentId: "counter" },
        { allowSystem: true },
      );
      expect(appCount.result).toBe(1);
      expect(componentCount.result).toBe(1);
    } finally {
      db.close();
    }
  });

  test("the parent Runtime routes a component upload token to the component storage", async () => {
    const { runtime, db } = setup();
    try {
      const component = runtime.components.get("counter")!;
      const uploadUrl = component.storage.generateUploadUrl();
      const token = new URL(uploadUrl, "http://localhost").searchParams.get("token")!;

      const response = await runtime.handleStorageUpload(
        new Request("http://localhost/_storage/upload", {
          method: "POST",
          body: "component upload",
        }),
        token,
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as { storageId: string };
      expect(component.storage.getMetadata(body.storageId)).not.toBeNull();
      expect(runtime.storage.getMetadata(body.storageId)).toBeNull();

      const download = await runtime.handleStorageDownload(body.storageId, "counter");
      expect(await download.text()).toBe("component upload");
      const wrongNamespace = await runtime.handleStorageDownload(body.storageId);
      expect(wrongNamespace.status).toBe(404);
    } finally {
      db.close();
    }
  });

  test("component scheduled jobs are stored separately, aggregated for display and run by the DO alarm", async () => {
    const { runtime, db } = setup();
    try {
      const component = runtime.components.get("counter")!;
      const appJob = runtime.scheduler.create(
        "items:add",
        { value: "app scheduled" },
        Date.now() + 60_000,
        "mutation",
      );
      runtime.scheduler.insert(appJob);
      const componentJob = (
        await runtime.runComponentMutation("counter", "items:schedule", {
          text: "component scheduled",
          delayMs: 60_000,
        })
      ).result as string;

      const all = runtime.listAllScheduledJobs({ limit: 10 });
      expect(all.total).toBe(2);
      expect(all.jobs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: appJob.id }),
          expect.objectContaining({ id: componentJob, component: "counter" }),
        ]),
      );

      const system = await runtime.runQuery(
        "_system/frontend/paginatedScheduledJobs:default",
        {
          paginationOpts: { numItems: 10, cursor: "0" },
          componentId: "counter",
        },
        { allowSystem: true },
      );
      const page = system.result as {
        page: Array<{ _id: string; component: string | null }>;
      };
      expect(page.page).toEqual([
        expect.objectContaining({ _id: componentJob, component: "counter" }),
      ]);

      await runtime.runDueScheduledJobs(Date.now() + 61_000);
      expect((await runtime.runPublicQuery("items:list", {})).result).toEqual([
        expect.objectContaining({ value: "app scheduled" }),
      ]);
      expect(
        (await runtime.runComponentQuery("counter", "items:list", {})).result,
      ).toEqual([expect.objectContaining({ text: "component scheduled" })]);
      expect(component.scheduler.get(componentJob)?.state).toBe("success");
    } finally {
      db.close();
    }
  });

  test("a snapshot includes component storage", async () => {
    const { runtime, db } = setup();
    try {
      const component = runtime.components.get("counter")!;
      const id = await component.storage.store(
        new TextEncoder().encode("snapshot component file"),
      );
      const snapshot = await runtime.snapshots.create("component storage");
      expect(snapshot.fileCount).toBe(1);

      await component.storage.delete(id);
      expect(await component.storage.get(id)).toBeNull();
      await runtime.snapshots.restore(snapshot.id);
      expect(new TextDecoder().decode((await component.storage.get(id))!)).toBe(
        "snapshot component file",
      );
    } finally {
      db.close();
    }
  });
});

describe("component-local cron", () => {
  test("component crons do not pollute the app's crons and run from the parent alarm", async () => {
    const crons = cronJobs();
    crons.interval(
      "component cron",
      { seconds: 60 },
      makeFunctionReference<"mutation">("items:add"),
      { text: "from component cron" },
    );
    const { runtime, db } = createTestRuntime({
      schema: appSchema,
      modules: appModules,
      components: {
        counter: {
          schema: componentSchema,
          modules: { ...componentModules, crons },
        },
      },
    });
    try {
      const component = runtime.components.get("counter")!;
      expect(runtime.crons.list()).toHaveLength(0);
      expect(component.crons.list()).toHaveLength(1);
      const nextRun = component.crons.list()[0]!.nextRun;

      await runtime.runDueScheduledJobs(nextRun + 1);
      expect(
        (await runtime.runComponentQuery("counter", "items:list", {})).result,
      ).toEqual([expect.objectContaining({ text: "from component cron" })]);
    } finally {
      db.close();
    }
  });
});

describe("nested components", () => {
  const childSchema = defineSchema({
    notes: defineTable({ body: v.string() }),
  });
  const childModules = {
    notes: {
      add: mutation({
        args: { body: v.string() },
        handler: async (ctx: any, args: { body: string }) =>
          ctx.db.insert("notes", { body: args.body }),
      }),
      list: query({
        args: {},
        handler: async (ctx: any) => ctx.db.query("notes").collect(),
      }),
      schedule: mutation({
        args: { body: v.string() },
        handler: async (ctx: any, args: { body: string }) =>
          ctx.scheduler.runAfter(60_000, "notes:add" as never, { body: args.body }),
      }),
    },
  };

  function nestedSetup() {
    return createTestRuntime({
      schema: appSchema,
      modules: appModules,
      components: {
        counter: {
          schema: componentSchema,
          modules: componentModules,
          components: {
            notes: { schema: childSchema, modules: childModules },
          },
        },
      },
    });
  }

  test("the parent.child path calls the child component with fully isolated tables / namespace", async () => {
    const { runtime, db } = nestedSetup();
    try {
      expect(runtime.component("counter.notes")).toBeDefined();
      expect(runtime.component("counter/notes")).toBeDefined();
      expect(runtime.component("counter.missing")).toBeUndefined();

      await runtime.runComponentMutation("counter", "items:add", { text: "parent" });
      await runtime.runComponentMutation("counter.notes", "notes:add", { body: "child" });

      expect(
        (await runtime.runComponentQuery("counter", "items:list", {})).result,
      ).toEqual([expect.objectContaining({ text: "parent" })]);
      expect(
        (await runtime.runComponentQuery("counter.notes", "notes:list", {})).result,
      ).toEqual([expect.objectContaining({ body: "child" })]);

      // The physical SQLite table name is parent/child/table, so neither the app nor the
      // parent component can see the child's tables.
      expect(runtime.store.findTable("counter/notes/notes")).toBeDefined();
      expect(runtime.store.findTable("counter/items")).toBeDefined();
      expect(runtime.store.findTable("items")).toBeDefined();

      // The system UDFs / dashboard use the dot-separated path.
      const modules = await runtime.runQuery(
        "_system/frontend/modules:listForAllComponents",
        {},
        { allowSystem: true },
      );
      const paths = (modules.result as Array<[string | null, unknown]>).map(
        ([path]) => path,
      );
      expect(paths).toContain("counter");
      expect(paths).toContain("counter.notes");

      const mapping = await runtime.runQuery(
        "_system/frontend/getTableMapping",
        { componentId: "counter.notes" },
        { allowSystem: true },
      );
      expect(Object.values(mapping.result as Record<string, string>)).toEqual(["notes"]);

      // The child's scheduled jobs carry the full path in the aggregated list.
      await runtime.runComponentMutation("counter.notes", "notes:schedule", {
        body: "scheduled child",
      });
      const jobs = runtime.listAllScheduledJobs({ limit: 10 });
      expect(jobs.jobs).toEqual(
        expect.arrayContaining([expect.objectContaining({ component: "counter.notes" })]),
      );

      // Execution logs carry the full component path too.
      const logs = runtime.getAllExecutionLogs(20);
      expect(logs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: "notes:list",
            component: "counter.notes",
          }),
        ]),
      );
    } finally {
      db.close();
    }
  });

  test("a snapshot includes nested components and child data survives the restore", async () => {
    const { runtime, db } = nestedSetup();
    try {
      await runtime.runComponentMutation("counter.notes", "notes:add", {
        body: "snapshot child",
      });
      const snapshot = await runtime.snapshots.export("nested");
      expect(Object.keys(snapshot.components ?? {})).toEqual(
        expect.arrayContaining(["counter", "counter.notes"]),
      );

      await runtime.runComponentMutation("counter.notes", "notes:add", {
        body: "after snapshot",
      });
      await runtime.snapshots.restore(snapshot);
      expect(
        (await runtime.runComponentQuery("counter.notes", "notes:list", {})).result,
      ).toEqual([expect.objectContaining({ body: "snapshot child" })]);
    } finally {
      db.close();
    }
  });
});

describe("component function references", () => {
  test("resolves Vultro handles and Convex reference paths", () => {
    expect(resolveFunctionReference("vultro:///items:add")).toEqual({
      path: "items:add",
      componentPath: undefined,
      rootScoped: true,
    });
    expect(resolveFunctionReference("vultro://counter/items:add")).toEqual({
      path: "items:add",
      componentPath: "counter",
      rootScoped: true,
    });
    expect(
      resolveFunctionReference({
        [Symbol.for("toReferencePath")]: "_reference/childComponent/counter/items/add",
      }),
    ).toEqual({
      path: "items:add",
      componentPath: "counter",
    });
  });

  test("app queries / mutations / actions can call component functions through a component reference", async () => {
    const componentAdd = makeComponentFunctionReference("counter", "items:add");
    const componentList = makeComponentFunctionReference("counter", "items:list");
    const { runtime, db } = createTestRuntime({
      schema: appSchema,
      modules: {
        ...appModules,
        bridge: {
          read: query({
            args: {},
            handler: async (ctx: any) => ctx.runQuery(componentList, {}),
          }),
          write: mutation({
            args: { text: v.string() },
            handler: async (ctx: any, args: { text: string }) => {
              await ctx.runMutation(componentAdd, { text: args.text });
              return ctx.runQuery(componentList, {});
            },
          }),
          invoke: action({
            args: { text: v.string() },
            handler: async (ctx: any, args: { text: string }) => {
              await ctx.runMutation(componentAdd, { text: args.text });
              return ctx.runQuery(componentList, {});
            },
          }),
        },
      },
      components: {
        counter: { schema: componentSchema, modules: componentModules },
      },
    });
    try {
      expect((await runtime.runQuery("bridge:read", {})).result).toEqual([]);

      // Writing to a component inside a mutation uses the component's own write
      // transaction, and later reads in the parent transaction see the data.
      expect(
        (await runtime.runMutation("bridge:write", { text: "from mutation" })).result,
      ).toEqual([expect.objectContaining({ text: "from mutation" })]);

      expect(
        (await runtime.runAction("bridge:invoke", { text: "from action" })).result,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ text: "from mutation" }),
          expect.objectContaining({ text: "from action" }),
        ]),
      );
    } finally {
      db.close();
    }
  });

  test("the scheduler can execute a component function handle", async () => {
    const { runtime, db } = createTestRuntime({
      schema: appSchema,
      modules: appModules,
      components: {
        counter: { schema: componentSchema, modules: componentModules },
      },
    });
    try {
      const job = runtime.scheduler.create(
        "vultro://counter/items:add",
        { text: "scheduled component" },
        Date.now(),
        "mutation",
      );
      runtime.scheduler.insert(job);
      await runtime.runDueScheduledJobs(Date.now() + 1_000);
      expect(
        (await runtime.runComponentQuery("counter", "items:list", {})).result,
      ).toEqual([expect.objectContaining({ text: "scheduled component" })]);
      expect(runtime.scheduler.get(job.id)?.state).toBe("success");
    } finally {
      db.close();
    }
  });
});

describe("cross-component transaction semantics", () => {
  test("rolling back an app mutation also reverts component writes", async () => {
    const componentAdd = makeComponentFunctionReference("counter", "items:add");
    const { runtime, db } = createTestRuntime({
      schema: appSchema,
      modules: {
        ...appModules,
        bridge: {
          failAfterWrite: mutation({
            args: {},
            handler: async (ctx: any) => {
              await ctx.runMutation(componentAdd, { text: "rolled back" });
              throw new Error("rollback");
            },
          }),
        },
      },
      components: {
        counter: { schema: componentSchema, modules: componentModules },
      },
    });
    try {
      await expect(runtime.runMutation("bridge:failAfterWrite", {})).rejects.toThrow(
        "rollback",
      );
      expect(
        (await runtime.runComponentQuery("counter", "items:list", {})).result,
      ).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("a vultro handle in the same runtime reuses the caller's transaction", async () => {
    const { runtime, db } = createTestRuntime({
      schema: appSchema,
      modules: {
        ...appModules,
        bridge: {
          writeThenRead: mutation({
            args: { value: v.string() },
            handler: async (ctx: any, args: { value: string }) => {
              await ctx.db.insert("items", { value: args.value });
              return ctx.runQuery("vultro:///items:list", {});
            },
          }),
        },
      },
    });
    try {
      expect(
        (await runtime.runMutation("bridge:writeThenRead", { value: "pending" })).result,
      ).toEqual([expect.objectContaining({ value: "pending" })]);
    } finally {
      db.close();
    }
  });

  test("a failing component mutation only rolls back the child transaction, so the parent can still commit", async () => {
    const componentAddThenThrow = makeComponentFunctionReference(
      "counter",
      "items:addThenThrow",
    );
    const { runtime, db } = createTestRuntime({
      schema: appSchema,
      modules: {
        ...appModules,
        bridge: {
          catchChildFailure: mutation({
            args: {},
            handler: async (ctx: any) => {
              await expect(
                ctx.runMutation(componentAddThenThrow, { text: "partial" }),
              ).rejects.toThrow("component boom");
              await ctx.db.insert("items", { value: "parent kept" });
              return "ok";
            },
          }),
        },
      },
      components: {
        counter: { schema: componentSchema, modules: componentModules },
      },
    });
    try {
      expect((await runtime.runMutation("bridge:catchChildFailure", {})).result).toBe(
        "ok",
      );
      expect((await runtime.runPublicQuery("items:list", {})).result).toEqual([
        expect.objectContaining({ value: "parent kept" }),
      ]);
      expect(
        (await runtime.runComponentQuery("counter", "items:list", {})).result,
      ).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("an insert followed by a patch in one transaction still counts as an insert", async () => {
    const componentAdd = makeComponentFunctionReference("counter", "items:add");
    const componentPatch = makeComponentFunctionReference("counter", "items:patch");
    const { runtime, db } = createTestRuntime({
      schema: appSchema,
      modules: {
        ...appModules,
        bridge: {
          addAndPatch: mutation({
            args: {},
            handler: async (ctx: any) => {
              const id = await ctx.runMutation(componentAdd, { text: "v1" });
              await ctx.runMutation(componentPatch, { id, text: "v2" });
              return id;
            },
          }),
        },
      },
      components: {
        counter: { schema: componentSchema, modules: componentModules },
      },
    });
    try {
      await runtime.runMutation("bridge:addAndPatch", {});
      const ops = db
        .query(
          `SELECT op FROM _vultro_history WHERE table_name = 'counter/items' ORDER BY seq`,
        )
        .all() as Array<{ op: string }>;
      expect(ops.map((row) => row.op)).toEqual(["insert"]);
      expect(
        (await runtime.runComponentQuery("counter", "items:list", {})).result,
      ).toEqual([expect.objectContaining({ text: "v2" })]);
    } finally {
      db.close();
    }
  });

  test("a component default-export reference resolves to the module path", () => {
    expect(
      resolveFunctionReference({
        [Symbol.for("toReferencePath")]: "_reference/childComponent/worker/jobs/default",
      }),
    ).toEqual({
      path: "jobs",
      componentPath: "worker",
    });
  });
});
