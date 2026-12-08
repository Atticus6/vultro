import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  D1DeploymentStore,
  mutation,
  query,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
} from "@vultro/core";
import {
  createR2BlobStore,
  type R2BucketLike,
  type R2ObjectBodyLike,
} from "@vultro/storage-r2";
import { d1Store } from "../../docstore-d1/src/index.ts";
import "../../docstore-d1/src/runtime.ts";
import { createRuntime } from "@vultro/runtime-cf";
import { Runtime } from "@vultro/core";
import { createSqlExecutorFromQueryable } from "@vultro/core";
import { createTestRuntime } from "@vultro/core/test";

/** In-memory R2 bucket: implements only the object operations StorageService uses. */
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

/** Simulates an async D1's prepare/bind/run/first/all on top of bun:sqlite. */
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

/** Simulates DO storage.sql (the synchronous interface) on top of bun:sqlite. */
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

describe("D1 execution log persistence", () => {
  test("Project Usage still shows the calls after the Runtime is rebuilt", async () => {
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
      docStore: d1Store(),
      backend: "d1" as const,
      d1,
    };

    const first = new Runtime(options);
    await first.loadBackends();
    await first.runPublicMutation("notes:add", { text: "persisted" });
    await first.runPublicQuery("notes:list", {});
    await first.flushExecutionLogs();
    expect(first.usageStats().totals.invocations).toBe(2);

    // Rebuild the Runtime and load from D1 on cold start, simulating a DO redeploy.
    const restarted = new Runtime(options);
    await restarted.loadBackends();
    const logs = restarted.getAllExecutionLogs();
    expect(logs).toHaveLength(2);
    expect(logs.map((entry) => entry.path)).toEqual(["notes:list", "notes:add"]);
    expect(restarted.usageStats().totals.invocations).toBe(2);
    expect(
      logs.find((entry) => entry.path === "notes:add")?.usageStats.databaseWriteDocuments,
    ).toBe(1);
    db.close();
  });
});

describe("R2 file content backend", () => {
  test("ctx.storage writes R2 + metadata, deletion cleans up objects, and a lost R2 object falls back to SQLite", async () => {
    const fake = createFakeR2();
    const { runtime, db } = createTestRuntime({
      schema,
      modules,
      blobs: createR2BlobStore({ bucket: fake.bucket, prefix: "play" }),
    });
    try {
      const storageId = await runtime.storage.store(
        new TextEncoder().encode("r2 content"),
        { contentType: "text/plain" },
      );
      const key = `play/objects/${storageId}`;
      expect(fake.objects.has(key)).toBe(true);
      expect(new TextDecoder().decode((await runtime.storage.get(storageId))!)).toBe(
        "r2 content",
      );
      expect(runtime.storage.getMetadata(storageId)).toMatchObject({
        size: 10,
        contentType: "text/plain",
      });

      // When the R2 object is lost, the base64 copy in SQLite still keeps downloads working.
      fake.objects.delete(key);
      expect(new TextDecoder().decode((await runtime.storage.get(storageId))!)).toBe(
        "r2 content",
      );

      await runtime.storage.delete(storageId);
      expect(fake.objects.has(key)).toBe(false);
      expect(await runtime.storage.get(storageId)).toBeNull();
    } finally {
      db.close();
    }
  });

  test("snapshot restore writes file contents back into R2", async () => {
    const fake = createFakeR2();
    const { runtime, db } = createTestRuntime({
      schema,
      modules,
      blobs: createR2BlobStore({ bucket: fake.bucket, prefix: "snapshot" }),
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
      expect(new TextDecoder().decode((await runtime.storage.get(storageId))!)).toBe(
        "snapshot to r2",
      );
    } finally {
      db.close();
    }
  });
});

describe("D1 deployment persistence backend", () => {
  test("save / load / summary preserve the complete snapshot", async () => {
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

      // Restore the D1 snapshot into a brand-new Runtime; document IDs / contents stay identical.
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

describe("D1 cold-start restore", () => {
  test("the first DO write-throughs to D1 on commit and an empty second DO restores automatically", async () => {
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

describe("direct-D1 DocumentStore", () => {
  test("a mutation writes straight to D1 and documents load from D1 after a restart", async () => {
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

      // The document really is in D1's _vultro_documents table.
      const row = await d1Database
        .prepare("SELECT COUNT(*) AS total FROM _vultro_documents")
        .first<{ total: number }>();
      expect(Number(row?.total ?? 0)).toBe(1);

      // Clear the sync mirror to prove user queries go through an async D1 scan, not the cache.
      for (const map of (
        (first as any).runtime.store.docMap as Map<number, Map<string, unknown>>
      ).values()) {
        map.clear();
      }
      const afterClear = await first.fetch(
        new Request("http://localhost/api/query", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: "notes:list", args: [{}] }),
        }),
      );
      expect(
        ((await afterClear.json()) as { value: Array<{ text: string }> }).value,
      ).toEqual([expect.objectContaining({ text: "d1 direct" })]);

      // Documents must be read from D1 directly, not from the in-memory mirror.
      const firstRuntime = (first as any).runtime;
      const d1Notes = (await firstRuntime.scanTableAsync("notes")) as Array<{
        text: string;
      }>;
      expect(d1Notes).toEqual(
        expect.arrayContaining([expect.objectContaining({ text: "d1 direct" })]),
      );
      const history = await firstRuntime.listHistoryAsync({ table: "notes" });
      expect(history.total).toBeGreaterThanOrEqual(1);

      // scheduler / storage / snapshot use the same D1 database too.
      await firstRuntime.storage.load();
      await firstRuntime.storage.store(new TextEncoder().encode("d1 storage file"), {
        contentType: "text/plain",
      });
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

    // A brand-new DO SQLite (empty database) relies solely on the D1 cold-start restore for documents.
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
