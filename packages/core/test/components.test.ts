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
  test("组件有独立的表命名空间和函数注册表", async () => {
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

      // 组件函数可以用自己的 ID 读取自己的文档。
      const byId = await runtime.runComponentQuery("counter", "items:get", {
        id: componentId,
      });
      expect(byId.result).toMatchObject({ text: "component item" });

      // 底层表名带组件前缀，app 的表不受影响。
      expect(runtime.store.findTable("items")).toBeDefined();
      expect(runtime.store.findTable("counter/items")).toBeDefined();
    } finally {
      db.close();
    }
  });

  test("HTTP API 通过 componentPath 调用组件", async () => {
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

  test("系统 UDF 能看到组件列表和模块", async () => {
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

  test("未挂载的组件返回明确错误", async () => {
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
  test("快照同时恢复 app 和 component 数据", async () => {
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
  test("文件存储按组件隔离，Dashboard 文件 URL 带 component", async () => {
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

  test("组件上传 token 由父 Runtime 路由到组件 storage", async () => {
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

  test("组件计划任务独立存储、聚合展示并在 DO alarm 中执行", async () => {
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

  test("快照包含组件 storage", async () => {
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
  test("组件 cron 不污染 app cron，并由父 alarm 执行", async () => {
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

describe("嵌套组件", () => {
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

  test("parent.child 路径可调用子组件，表 / 命名空间完全隔离", async () => {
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

      // SQLite 物理表名使用 parent/child/table，app 和父组件都看不到子组件表。
      expect(runtime.store.findTable("counter/notes/notes")).toBeDefined();
      expect(runtime.store.findTable("counter/items")).toBeDefined();
      expect(runtime.store.findTable("items")).toBeDefined();

      // 系统 UDF / Dashboard 使用点分路径。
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

      // 子组件的计划任务在聚合列表里带完整路径。
      await runtime.runComponentMutation("counter.notes", "notes:schedule", {
        body: "scheduled child",
      });
      const jobs = runtime.listAllScheduledJobs({ limit: 10 });
      expect(jobs.jobs).toEqual(
        expect.arrayContaining([expect.objectContaining({ component: "counter.notes" })]),
      );

      // 执行日志也带完整组件路径。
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

  test("快照包含嵌套组件，恢复后子组件数据仍然存在", async () => {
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

describe("组件函数引用", () => {
  test("解析 Vultro 句柄与 Convex reference path", () => {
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

  test("app 的 query / mutation / action 可以通过组件引用调用组件函数", async () => {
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

      // mutation 内写组件会使用组件自己的写事务，父事务后续读取能看到数据。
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

  test("scheduler 可以执行组件函数句柄", async () => {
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

describe("跨组件事务语义", () => {
  test("app mutation 回滚会同时撤销组件写入", async () => {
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

  test("同 runtime 的 vultro 句柄复用调用方事务", async () => {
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

  test("组件 mutation 失败只回滚子事务，父 mutation 可以继续提交", async () => {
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

  test("同一事务内 insert 后 patch 仍记录为 insert", async () => {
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

  test("组件默认导出引用解析为模块路径", () => {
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
