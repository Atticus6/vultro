import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { mutation, query } from "@vultro/core";
import {
  createDataServiceRpc,
  createSyncTransportRpc,
  createUdfExecutorRpc,
} from "@vultro/runtime-cf";
import { defineWorker } from "@vultro/runtime-cf";
import { pgStore } from "@vultro/docstore-postgres";
import "@vultro/docstore-postgres/runtime";
import { mysqlStore } from "@vultro/docstore-mysql";
import "@vultro/docstore-mysql/runtime";

const schema = defineSchema({
  messages: defineTable({ body: v.string() }),
});
const modules = {
  messages: {
    add: mutation({
      args: { body: v.string() },
      handler: async (ctx: any, args: { body: string }) =>
        ctx.db.insert("messages", args),
    }),
    list: query({
      args: {},
      handler: async (ctx: any) => ctx.db.query("messages").collect(),
    }),
  },
};

function fakeEnv() {
  const calls: Array<{ url: string; body: any }> = [];
  const namespace = (name: string) => ({
    idFromName: (value: string) => `${name}:${value}`,
    get: () => ({
      async fetch(request: Request) {
        calls.push({ url: request.url, body: await request.json() });
        return Response.json({ status: "success", value: 42 });
      },
    }),
  });
  return {
    calls,
    env: {
      VULTRO_DO: namespace("do"),
      VULTRO_SYNC_DO: namespace("sync"),
      VULTRO_SYNC_SHARDS: "2",
    } as any,
  };
}

describe("defineWorker 组合 API", () => {
  test("返回 DO / RPC / worker / manifest / bindings", () => {
    const composition = defineWorker({ schema, modules, docstore: "d1" });
    expect(typeof composition.RuntimeDO).toBe("function");
    expect(typeof composition.SyncDO).toBe("function");
    expect(typeof composition.UdfExecutorRpc).toBe("function");
    expect(typeof composition.DataService).toBe("function");
    expect(typeof composition.SyncTransportRpc).toBe("function");
    expect(typeof composition.worker).toBe("object");
    expect(composition.runtime.version).toBe(1);
    expect(composition.runtime.storage.docstore).toBe("d1");
    expect(composition.runtime.sync.topology).toBe("single");
    expect(composition.requiredBindings.map((binding) => binding.binding)).toEqual(
      expect.arrayContaining(["VULTRO_DO", "VULTRO_SYNC_DO", "VULTRO_D1"]),
    );
  });

  test("wrangler() / checkWrangler() 检查绑定", () => {
    const composition = defineWorker({ schema, modules, docstore: "d1" });
    const fragment = composition.wrangler();
    expect(fragment.durable_objects.bindings).toEqual(
      expect.arrayContaining([
        { name: "VULTRO_DO", class_name: "VultroDO" },
        { name: "VULTRO_SYNC_DO", class_name: "VultroSyncDO" },
      ]),
    );
    expect(fragment.d1_databases?.[0]?.binding).toBe("VULTRO_D1");

    expect(composition.checkWrangler(fragment)).toEqual([]);
    const missing = composition.checkWrangler({});
    expect(missing.length).toBeGreaterThan(0);
    expect(missing.join("\n")).toContain("VULTRO_DO");
  });

  test("global-auto 返回 SyncCoordinatorDO 和 KV/DO bindings", () => {
    const composition = defineWorker({
      schema,
      modules,
      sync: { topology: "global-auto", regions: ["enam", "weur"], shardsPerRegion: 2 },
    });
    expect(typeof composition.SyncCoordinatorDO).toBe("function");
    expect(composition.requiredBindings.map((binding) => binding.binding)).toEqual(
      expect.arrayContaining(["VULTRO_SYNC_COORDINATOR", "VULTRO_SYNC_SHARD_MAP"]),
    );
    expect(composition.wrangler().kv_namespaces?.[0]?.binding).toBe(
      "VULTRO_SYNC_SHARD_MAP",
    );
    expect(composition.wrangler().durable_objects.bindings).toEqual(
      expect.arrayContaining([
        {
          name: "VULTRO_SYNC_COORDINATOR",
          class_name: "VultroSyncCoordinatorDO",
        },
      ]),
    );
    expect(composition.checkWrangler(composition.wrangler())).toEqual([]);
    expect(composition.runtime.sync.topology).toBe("global-auto");
  });

  test("isolated execution 返回真实 UdfExecutorRpc 和 service bindings", async () => {
    const composition = defineWorker({
      schema,
      modules,
      execution: "isolated",
    });
    expect(composition.runtime.execution.strategy).toBe("isolated");
    expect(composition.requiredBindings.map((binding) => binding.binding)).toEqual(
      expect.arrayContaining(["UDF_WORKER", "DATA_SERVICE"]),
    );
    expect(composition.wrangler().services?.map((service) => service.binding)).toEqual(
      expect.arrayContaining(["UDF_WORKER", "DATA_SERVICE"]),
    );

    const docs: any[] = [];
    const service = {
      async storeGet(_table: string, id: string) {
        return docs.find((doc) => doc._id === id) ?? null;
      },
      async storeScan() {
        return docs;
      },
      async storeCommit(writes: any[], timestamp: number) {
        for (const write of writes) {
          if (write.kind === "delete") {
            const index = docs.findIndex((doc) => doc._id === write.id);
            if (index >= 0) docs.splice(index, 1);
          } else {
            const index = docs.findIndex((doc) => doc._id === write.doc._id);
            if (index >= 0) docs[index] = write.doc;
            else docs.push(write.doc);
          }
        }
        return { version: timestamp };
      },
      async storeSearch() {
        return null;
      },
      async storeVector() {
        return null;
      },
    };
    const Executor = composition.UdfExecutorRpc as new (
      ctx: unknown,
      env: any,
    ) => {
      mutation(path: string, args: string): Promise<any>;
      query(path: string): Promise<any>;
    };
    const executor = new Executor({}, { DATA_SERVICE: service });
    await executor.mutation("messages:add", JSON.stringify({ body: "isolated" }));
    const result = await executor.query("messages:list");
    expect(result.value).toHaveLength(1);
    expect(result.value[0].body).toBe("isolated");
  });

  test("RPC entrypoints 转发到 DO / SyncDO", async () => {
    const fake = fakeEnv();
    const Data = createDataServiceRpc();
    const data = new Data({}, fake.env);
    const result = await data.query(
      "messages:list",
      JSON.stringify({}),
      JSON.stringify({ subject: "user-1" }),
    );
    expect(result).toMatchObject({ status: "success", value: 42 });
    expect(fake.calls[0]!.url).toContain("/internal/query");
    expect(fake.calls[0]!.body).toMatchObject({
      path: "messages:list",
      args: {},
      identity: { subject: "user-1" },
    });

    const Executor = createUdfExecutorRpc();
    const executor = new Executor({}, fake.env);
    await executor.execute("mutation", "messages:add", JSON.stringify({ body: "x" }));
    expect(fake.calls[1]!.url).toContain("/internal/mutation");

    const Transport = createSyncTransportRpc();
    const transport = new Transport({}, fake.env);
    await transport.notify(9, 1);
    expect(fake.calls[2]!.url).toContain("/notify");
    expect(fake.calls[2]!.body).toEqual({ version: 9 });

    await transport.broadcast(10);
    expect(fake.calls).toHaveLength(5);
  });

  test("支持自定义 WorkerEntrypoint 基类", async () => {
    class Base {
      constructor(
        public ctx: unknown,
        public env: any,
      ) {}
    }
    const fake = fakeEnv();
    const Data = createDataServiceRpc({ workerEntrypointBase: Base as never });
    const data = new Data({ request: true }, fake.env);
    expect(data.ctx).toEqual({ request: true });
    await data.mutation("messages:add", JSON.stringify({ body: "x" }));
    expect(fake.calls[0]!.url).toContain("/internal/mutation");
  });

  test("postgres / mysql 不再生成 Hyperdrive 绑定", () => {
    const postgres = defineWorker({
      schema,
      modules,
      docstore: "postgres",
      postgres: { client: { query: async () => ({ rows: [] }) } },
      docStore: pgStore(),
    });
    expect(postgres.requiredBindings.map((binding) => binding.binding)).not.toContain(
      "HYPERDRIVE",
    );
    expect((postgres.wrangler() as { hyperdrive?: unknown }).hyperdrive).toBeUndefined();
    expect(postgres.runtime.storage.docstore).toBe("postgres");

    const mysql = defineWorker({
      schema,
      modules,
      docstore: "mysql",
      mysql: { client: { query: async () => ({ rows: [] }) } },
      docStore: mysqlStore(),
    });
    expect((mysql.wrangler() as { hyperdrive?: unknown }).hyperdrive).toBeUndefined();
    expect(mysql.runtime.storage.docstore).toBe("mysql");
  });
});
