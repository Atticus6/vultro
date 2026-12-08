import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  mutation,
  query,
  resolveSyncRegions,
  resolveSyncShardCount,
  selectSyncShard,
  syncShardName,
  syncShardNames,
  syncShardRegion,
} from "@vultro/core";
import { createRuntime, createRuntimeWorker } from "@vultro/runtime-cf";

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

/** Builds a usable DO state; transactions are simply forwarded synchronously. */
function createState() {
  const db = new Database(":memory:");
  const pending: Promise<unknown>[] = [];
  return {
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
}

describe("SyncDO sharding helpers", () => {
  test("parsing / naming / explicit shard selection", () => {
    expect(resolveSyncShardCount("4")).toBe(4);
    expect(resolveSyncShardCount(0)).toBe(1);
    expect(resolveSyncShardCount("bad", 3)).toBe(3);
    expect(resolveSyncShardCount(999)).toBe(64);
    expect(syncShardName(0)).toBe("global");
    expect(syncShardName(2)).toBe("sync-2");
    expect(syncShardNames(3)).toEqual(["global", "sync-1", "sync-2"]);

    expect(selectSyncShard(new Request("http://x/api/1/sync?shard=2"), 4)).toBe(2);
    expect(selectSyncShard(new Request("http://x/api/1/sync?shard=99"), 4)).toBe(3);
    const request = new Request("http://x/api/1/sync", {
      headers: { "cf-connecting-ip": "203.0.113.7" },
    });
    expect(selectSyncShard(request, 4)).toBe(selectSyncShard(request, 4));
  });

  test("region list parsing and region-affinity selection", () => {
    expect(resolveSyncRegions("enam,weur,apac,eeur")).toEqual([
      "enam",
      "weur",
      "apac",
      "eeur",
    ]);
    expect(resolveSyncRegions("bad,ENAM, apac ")).toEqual(["enam", "apac"]);
    const regions = resolveSyncRegions("enam,weur,apac,eeur") as Array<
      "enam" | "weur" | "apac" | "eeur"
    >;
    expect(syncShardRegion(regions, 2)).toBe("apac");
    expect(
      selectSyncShard(new Request("http://x/api/1/sync?region=apac"), 4, regions),
    ).toBe(2);
    expect(
      selectSyncShard(
        new Request("http://x/api/1/sync", {
          headers: { "x-vultro-sync-region": "eeur" },
        }),
        4,
        regions,
      ),
    ).toBe(3);
  });

  test("the Worker routes by shard parameter and forwards the locationHint", async () => {
    const calls: Array<{ name: string; hint?: string }> = [];
    const env = {
      VULTRO_SYNC_DO: {
        idFromName(name: string) {
          return name;
        },
        get(name: string, options?: { locationHint?: string }) {
          calls.push({ name, hint: options?.locationHint });
          return {
            async fetch(request: Request) {
              return Response.json({
                id: name,
                shard: request.headers.get("x-vultro-sync-shard"),
                region: request.headers.get("x-vultro-sync-region"),
              });
            },
          };
        },
      },
    };
    const worker = createRuntimeWorker(4, ["enam", "weur", "apac", "eeur"]);
    const response = await worker.fetch(
      new Request("http://x/api/1.51.0/sync?shard=2"),
      env as never,
    );
    expect(await response.json()).toMatchObject({
      id: "sync-2",
      shard: "2",
      region: "apac",
    });
    expect(calls).toEqual([{ name: "sync-2", hint: "apac" }]);
  });
});

describe("cross-shard / cross-region version propagation", () => {
  test("VultroDO fans the same version out to every shard after a commit", async () => {
    const notices: Array<{ name: string; version: number; region?: string }> = [];
    const env = {
      VULTRO_SYNC_DO: {
        idFromName(name: string) {
          return name;
        },
        get(name: string, options?: { locationHint?: string }) {
          return {
            async fetch(request: Request) {
              if (new URL(request.url).pathname === "/notify") {
                const body = (await request.json()) as { version: number };
                notices.push({
                  name,
                  version: body.version,
                  region: options?.locationHint,
                });
                return Response.json({
                  ok: true,
                  latestVersion: body.version,
                  connections: 0,
                });
              }
              return Response.json({ ok: true, latestVersion: 0, connections: 0 });
            },
          };
        },
      },
    };

    const runtime = createRuntime({
      schema,
      modules,
      sync: { shards: 3, regions: ["enam", "weur", "apac"] },
    });
    const state = createState();
    const durable = new (runtime.VultroDO as any)(state, env);
    try {
      await state.flush();
      const response = await durable.fetch(
        new Request("http://localhost/api/mutation", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: "notes:add", args: [{ text: "shard fanout" }] }),
        }),
      );
      const body = (await response.json()) as { version: number };
      await state.flush();

      expect(notices.map((notice) => notice.name).sort()).toEqual([
        "global",
        "sync-1",
        "sync-2",
      ]);
      for (const notice of notices) expect(notice.version).toBe(body.version);
      expect(
        Object.fromEntries(notices.map((notice) => [notice.name, notice.region])),
      ).toEqual({ global: "enam", "sync-1": "weur", "sync-2": "apac" });
    } finally {
      await state.close();
    }
  });

  test("SyncDO advances latestVersion on notify and reports shard / region in health", async () => {
    const runtime = createRuntime({ schema, modules, sync: { shards: 2 } });
    const state = createState();
    const sync = new (runtime.VultroSyncDO as any)(state, {
      VULTRO_REGION: "test-region",
    });
    try {
      const notify = await sync.fetch(
        new Request("https://sync.internal/notify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ version: 42, shard: 1 }),
        }),
      );
      expect(await notify.json()).toMatchObject({ ok: true, latestVersion: 42 });

      const health = await sync.fetch(
        new Request("https://sync.internal/health", {
          headers: { "x-vultro-sync-shard": "1" },
        }),
      );
      expect(await health.json()).toMatchObject({
        ok: true,
        shard: 1,
        region: "test-region",
        latestVersion: 42,
      });
    } finally {
      await state.close();
    }
  });
});
