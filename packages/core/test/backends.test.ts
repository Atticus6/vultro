import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  D1DeploymentStore,
  createRuntime,
  mutation,
  query,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type R2BucketLike,
  type R2ObjectBodyLike,
} from "../src/index.ts";
import { Runtime } from "../src/runtime.ts";
import { createSqlExecutorFromQueryable } from "../src/sql.ts";
import { createTestRuntime } from "./helpers.ts";

/** 内存 R2 bucket：只实现 StorageService 使用到的对象操作。 */
function createFakeR2() {
  const objects = new Map<string, { bytes: Uint8Array; contentType?: string }>();
  const bucket: R2BucketLike = {
    async put(key, value, options) {
      const bytes =
        value instanceof Uint8Array
          ? value
          : value instanceof ArrayBuffer
            ? new Uint8Array(value)
            : typeof value === "string"
              ? new TextEncoder().encode(value)
              : new Uint8Array(await value.arrayBuffer());
      objects.set(key, { bytes, contentType: options?.httpMetadata?.contentType });
      return {};
    },
    async get(key): Promise<R2ObjectBodyLike | null> {
      const object = objects.get(key);
      if (!object) return null;
      return {
        async arrayBuffer() {
          return object.bytes.buffer.slice(
            object.bytes.byteOffset,
            object.bytes.byteOffset + object.bytes.byteLength,
          ) as ArrayBuffer;
        },
        httpMetadata: { contentType: object.contentType },
      };
    },
    async delete(key) {
      objects.delete(key);
    },
    async head(key) {
      return objects.has(key) ? {} : null;
    },
  };
  return { bucket, objects };
}

/** 用 bun:sqlite 模拟异步 D1 的 prepare/bind/run/first/all。 */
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

/** 用 bun:sqlite 模拟 DO storage.sql（同步接口）。 */
function createFakeDoState() {
  const db = new Database(":memory:");
  const pending: Promise<unknown>[] = [];
  const state = {
    storage: {
      sql: {
        exec(sql: string, ...params: unknown[]) {
          const head = sql.trimStart().slice(0, 16).toLowerCase();
          if (
            head.startsWith("select") ||
            head.startsWith("with") ||
            head.startsWith("pragma")
          ) {
            return { toArray: () => db.query(sql).all(...(params as never[])) };
          }
          db.run(sql, ...(params as never[]));
          return { toArray: () => [] };
        },
      },
      transactionSync<T>(fn: () => T): T {
        return fn();
      },
      async setAlarm() {},
      async getAlarm() {
        return null;
      },
      async deleteAlarm() {},
    },
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    async blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
      const promise = fn();
      pending.push(promise);
      return promise;
    },
    async flush() {
      await Promise.allSettled(pending.splice(0));
    },
    async close() {
      db.close();
    },
  };
  return state;
}

const schema = defineSchema({
  notes: defineTable({ text: v.string() }),
});
const modules = {
  notes: {
    add: mutation({
      args: { text: v.string() },
      handler: async (ctx: any, args: { text: string }) => ctx.db.insert("notes", args),
    }),
    list: query({
      args: {},
      handler: async (ctx: any) => ctx.db.query("notes").collect(),
    }),
  },
};

describe("D1 执行日志持久化", () => {
  test("重建 Runtime 后 Project Usage 仍能看到调用", async () => {
    const db = new Database(":memory:");
    const sql = createSqlExecutorFromQueryable({
      query: (text: string) => db.query(text),
      run: (text: string, ...params) => db.run(text, ...(params as never[])),
    });
    const d1 = createFakeD1();
    const options = {
      sql,
      schema,
      modules,
      backend: "d1" as const,
      d1,
    };

    const first = new Runtime(options);
    await first.loadBackends();
    await first.runPublicMutation("notes:add", { text: "persisted" });
    await first.runPublicQuery("notes:list", {});
    await first.flushExecutionLogs();
    expect(first.usageStats().totals.invocations).toBe(2);

    // 重新构造 Runtime 并走 D1 冷启动加载，模拟 DO 重新部署。
    const restarted = new Runtime(options);
    await restarted.loadBackends();
    const logs = restarted.getAllExecutionLogs();
    expect(logs).toHaveLength(2);
    expect(logs.map((entry) => entry.path)).toEqual([
      "notes:list",
      "notes:add",
    ]);
    expect(restarted.usageStats().totals.invocations).toBe(2);
    expect(
      logs.find((entry) => entry.path === "notes:add")?.usageStats
        .databaseWriteDocuments,
    ).toBe(1);
    db.close();
  });
});

describe("R2 文件内容后端", () => {
  test("ctx.storage 写 R2 + 元数据，删除时清理对象，R2 丢失可回退 SQLite", async () => {
    const fake = createFakeR2();
    const { runtime, db } = createTestRuntime({
      schema,
      modules,
      r2: { bucket: fake.bucket, prefix: "play" },
    });
    try {
      const storageId = await runtime.storage.store(
        new TextEncoder().encode("r2 content"),
        { contentType: "text/plain" },
      );
      const key = `play/objects/${storageId}`;
      expect(fake.objects.has(key)).toBe(true);
      expect(
        new TextDecoder().decode((await runtime.storage.get(storageId))!),
      ).toBe("r2 content");
      expect(runtime.storage.getMetadata(storageId)).toMatchObject({
        size: 10,
        contentType: "text/plain",
      });

      // R2 对象丢失时，SQLite 的 base64 副本仍能保证下载可用。
      fake.objects.delete(key);
      expect(
        new TextDecoder().decode((await runtime.storage.get(storageId))!),
      ).toBe("r2 content");

      await runtime.storage.delete(storageId);
      expect(fake.objects.has(key)).toBe(false);
      expect(await runtime.storage.get(storageId)).toBeNull();
    } finally {
      db.close();
    }
  });

  test("快照恢复会把文件内容重新写入 R2", async () => {
    const fake = createFakeR2();
    const { runtime, db } = createTestRuntime({
      schema,
      modules,
      r2: { bucket: fake.bucket, prefix: "snapshot" },
    });
    try {
      const storageId = await runtime.storage.store(
        new TextEncoder().encode("snapshot to r2"),
      );
      const snapshot = await runtime.snapshots.export("r2");
      await runtime.storage.delete(storageId);
      expect(fake.objects.size).toBe(0);

      await runtime.snapshots.restore(snapshot);
      expect(fake.objects.has(`snapshot/objects/${storageId}`)).toBe(true);
      expect(
        new TextDecoder().decode((await runtime.storage.get(storageId))!),
      ).toBe("snapshot to r2");
    } finally {
      db.close();
    }
  });
});

describe("D1 deployment 持久化后端", () => {
  test("save / load / summary 保留完整快照", async () => {
    const d1 = new D1DeploymentStore(createFakeD1(), "test");
    await d1.initialize();
    expect(await d1.load()).toBeNull();

    const { runtime, db } = createTestRuntime({ schema, modules });
    try {
      await runtime.runMutation("notes:add", { text: "from d1" });
      const snapshot = await runtime.snapshots.export("d1");
      const summary = await d1.save(snapshot);
      expect(summary).toMatchObject({
        id: "test",
        version: snapshot.deploymentVersion,
      });

      const loaded = await d1.load();
      expect(loaded?.format).toBe("vultro-snapshot");
      expect(loaded?.app.tables[0]?.name).toBe("notes");
      expect((await d1.summary())?.size).toBeGreaterThan(0);

      // 用 D1 快照恢复到一个全新的 Runtime，文档 ID / 内容保持一致。
      const fresh = createTestRuntime({ schema, modules });
      try {
        await fresh.runtime.snapshots.restore(loaded!);
        expect((await fresh.runtime.runPublicQuery("notes:list", {})).result).toEqual([
          expect.objectContaining({ text: "from d1" }),
        ]);
      } finally {
        fresh.db.close();
      }
    } finally {
      db.close();
    }
  });
});

describe("D1 冷启动恢复", () => {
  test("第一个 DO 提交写穿 D1，第二个空 DO 启动后自动恢复", async () => {
    const d1Database = createFakeD1();
    const runtime = createRuntime({
      schema,
      modules,
      d1: { database: d1Database, key: "cold-start" },
    });

    const firstState = createFakeDoState();
    const first = new (runtime.VultroDO as any)(firstState, {});
    try {
      const response = await first.fetch(
        new Request("http://localhost/api/mutation", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: "notes:add", args: [{ text: "cold start" }] }),
        }),
      );
      expect(response.status).toBe(200);
      await firstState.flush();
    } finally {
      await firstState.close();
    }

    const secondState = createFakeDoState();
    const second = new (runtime.VultroDO as any)(secondState, {});
    try {
      await secondState.flush();
      const response = await second.fetch(
        new Request("http://localhost/api/query", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: "notes:list", args: [{}] }),
        }),
      );
      const body = (await response.json()) as {
        status: string;
        value: Array<{ text: string }>;
      };
      expect(body.status).toBe("success");
      expect(body.value).toEqual([expect.objectContaining({ text: "cold start" })]);
    } finally {
      await secondState.close();
    }
  });
});

describe("D1 直连 DocumentStore", () => {
  test("mutation 直接写 D1，重启后从 D1 加载文档", async () => {
    const d1Database = createFakeD1();
    const runtime = createRuntime({
      schema,
      modules,
      d1: { database: d1Database },
      docstore: "d1",
    });

    const firstState = createFakeDoState();
    const first = new (runtime.VultroDO as any)(firstState, {});
    try {
      await firstState.flush();
      const response = await first.fetch(
        new Request("http://localhost/api/mutation", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: "notes:add", args: [{ text: "d1 direct" }] }),
        }),
      );
      expect(response.status).toBe(200);
      await firstState.flush();

      // 文档确实在 D1 的 _vultro_documents 表里。
      const row = await d1Database
        .prepare("SELECT COUNT(*) AS total FROM _vultro_documents")
        .first<{ total: number }>();
      expect(Number(row?.total ?? 0)).toBe(1);

      // 清空同步 mirror，证明用户 query 走的是 async D1 扫描而不是缓存。
      for (const map of ((first as any).runtime.store.docMap as Map<number, Map<string, unknown>>).values()) {
        map.clear();
      }
      const afterClear = await first.fetch(
        new Request("http://localhost/api/query", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: "notes:list", args: [{}] }),
        }),
      );
      expect(((await afterClear.json()) as { value: Array<{ text: string }> }).value).toEqual([
        expect.objectContaining({ text: "d1 direct" }),
      ]);

      // Dashboard 的 tables / analytics / history 也必须直接读 D1，而不是 mirror。
      const tablesBody = (await (
        await first.fetch(new Request("http://localhost/_dashboard/api/tables"))
      ).json()) as { tables: Array<{ name: string; count: number }> };
      expect(tablesBody.tables).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "notes", count: 1 })]),
      );
      const analyticsBody = (await (
        await first.fetch(new Request("http://localhost/_dashboard/api/analytics"))
      ).json()) as { totalDocuments: number };
      expect(analyticsBody.totalDocuments).toBeGreaterThanOrEqual(1);
      const historyBody = (await (
        await first.fetch(
          new Request("http://localhost/_dashboard/api/history?table=notes"),
        )
      ).json()) as { entries: unknown[]; total: number };
      expect(historyBody.total).toBeGreaterThanOrEqual(1);

      // scheduler / storage / snapshot 也使用同一个 D1 数据库。
      const firstRuntime = (first as any).runtime;
      await firstRuntime.storage.load();
      await firstRuntime.storage.store(
        new TextEncoder().encode("d1 storage file"),
        { contentType: "text/plain" },
      );
      firstRuntime.scheduler.insert(
        firstRuntime.scheduler.create(
          "notes:add",
          { text: "d1 scheduled" },
          Date.now() + 60_000,
          "mutation",
        ),
      );
      await firstRuntime.snapshots.create("d1 services");
      await firstRuntime.usageLimits.create({
        metric: "functionCalls",
        window: "day",
        limitType: "warning",
        limit: 100,
        enabled: true,
      });
      await firstRuntime.createTable("dynamic_d1");
      await firstRuntime.insertDocument("dynamic_d1", { value: "dynamic" });
      await firstRuntime.project.updateSettings({ name: "d1-project" });
      await firstRuntime.project.addDomain("d1.example.com");
      await firstRuntime.storage.flush();
      await firstRuntime.scheduler.flush();
      await firstRuntime.snapshots.flush();

      for (const [table, expected] of [
        ["_vultro_storage_files", 1],
        ["_vultro_scheduled_jobs", 1],
        ["_vultro_snapshots", 1],
        ["_vultro_usage_limits", 1],
        ["_vultro_tables", 2],
        ["_vultro_custom_domains", 1],
      ] as const) {
        const count = await d1Database
          .prepare(`SELECT COUNT(*) AS total FROM ${table}`)
          .first<{ total: number }>();
        expect({ table, total: Number(count?.total ?? 0) }).toEqual({
          table,
          total: expected,
        });
      }
    } finally {
      await firstState.close();
    }

    // 全新的 DO SQLite（空库）只依赖 D1 冷启动恢复文档。
    const secondState = createFakeDoState();
    const second = new (runtime.VultroDO as any)(secondState, {});
    try {
      await secondState.flush();
      const response = await second.fetch(
        new Request("http://localhost/api/query", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: "notes:list", args: [{}] }),
        }),
      );
      const body = (await response.json()) as {
        status: string;
        value: Array<{ text: string }>;
      };
      expect(body.value).toEqual([expect.objectContaining({ text: "d1 direct" })]);

      const secondRuntime = (second as any).runtime;
      expect(secondRuntime.storage.count()).toBe(1);
      expect(secondRuntime.scheduler.count()).toBe(1);
      expect(secondRuntime.snapshots.list()).toHaveLength(1);
      expect(secondRuntime.usageLimits.list()).toHaveLength(1);
      expect(secondRuntime.project.getSettings().name).toBe("d1-project");
      expect(secondRuntime.project.listDomains()).toEqual([
        expect.objectContaining({ domain: "d1.example.com" }),
      ]);
      expect(secondRuntime.schema.tables.has("dynamic_d1")).toBe(true);
      expect((await secondRuntime.listDocuments("dynamic_d1")).docs).toEqual([
        expect.objectContaining({ value: "dynamic" }),
      ]);
    } finally {
      await secondState.close();
    }
  });
});
