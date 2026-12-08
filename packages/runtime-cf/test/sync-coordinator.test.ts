import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  buildSyncShardMap,
  parseSyncShardMap,
  resolveRequestRegion,
  resolveSyncRouting,
  selectSyncShard,
  selectSyncShardFromMap,
  syncShardMapKey,
  type SyncShardMapKvLike,
} from "@vultro/core";
import { createRuntimeWorker, createSyncCoordinatorDO } from "@vultro/runtime-cf";
import type { DurableObjectStateLike } from "@vultro/runtime-cf";
import type { SqlValue } from "@vultro/core";

function createFakeDoState(): DurableObjectStateLike {
  const db = new Database(":memory:");
  return {
    storage: {
      sql: {
        exec(sql: string, ...params: SqlValue[]) {
          const head = sql.trimStart().slice(0, 6).toLowerCase();
          if (head === "select") {
            return {
              toArray: () =>
                db.query(sql).all(...(params as never[])) as Record<string, unknown>[],
            };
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
    waitUntil() {},
    async blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
      return fn();
    },
  };
}

function createFakeKv(): SyncShardMapKvLike & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    async get(key) {
      return values.get(key) ?? null;
    },
    async put(key, value) {
      values.set(key, value);
    },
  };
}

describe("global-auto SyncCoordinator", () => {
  test("scales out by connection count and writes the KV shard map", async () => {
    const state = createFakeDoState();
    const kv = createFakeKv();
    const Coordinator = createSyncCoordinatorDO({
      regions: ["enam", "weur"],
      shardsPerRegion: 1,
      targetConnectionsPerShard: 10,
    });
    const coordinator = new Coordinator(state, {
      VULTRO_SYNC_SHARD_MAP: kv,
    });

    const report = (shard: number, connections: number, region: string) =>
      coordinator.fetch(
        new Request("https://coordinator.internal/report", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ shard, connections, region }),
        }),
      );

    const first = (await (await report(0, 25, "enam")).json()) as any;
    // 25 connections / 10 per shard → at least 3 shards, and never below the base region count.
    expect(first.map.shards.length).toBeGreaterThanOrEqual(3);
    const stored = parseSyncShardMap(kv.values.get(syncShardMapKey("global")));
    expect(stored?.shards.length).toBe(first.map.shards.length);

    // Persistence: after rebuilding the Coordinator, GET /map still shows the earlier reports.
    const restarted = new Coordinator(state, { VULTRO_SYNC_SHARD_MAP: kv });
    const map = (await (
      await restarted.fetch(new Request("https://coordinator.internal/map"))
    ).json()) as any;
    expect(map.shards.length).toBe(first.map.shards.length);
  });

  test("buildSyncShardMap assigns regions and selectSyncShardFromMap honors an explicit shard", () => {
    const map = buildSyncShardMap({
      regions: ["enam", "weur"],
      shardsPerRegion: 2,
      targetConnectionsPerShard: 1000,
      reports: [{ shard: 0, connections: 10 }],
    });
    expect(map.shards).toHaveLength(4);
    expect(map.shards.map((entry) => entry.region)).toEqual([
      "enam",
      "weur",
      "enam",
      "weur",
    ]);
    const selected = selectSyncShardFromMap(
      new Request("https://example.com/sync?shard=3"),
      map,
    );
    expect(selected).toMatchObject({ shard: 3, name: "sync-3" });
  });
});

describe("countryMap / regionMap routing", () => {
  test("country / continent / defaultRegion precedence", () => {
    const de = new Request("https://example.com/sync");
    (de as unknown as { cf: unknown }).cf = { country: "DE", continent: "EU" };
    expect(resolveRequestRegion(de, { countryMap: { DE: "weur" } })).toBe("weur");

    const asia = new Request("https://example.com/sync");
    (asia as unknown as { cf: unknown }).cf = { country: "JP", continent: "AS" };
    expect(resolveRequestRegion(asia, { regionMap: { AS: "enam" } })).toBe("enam");

    const fallback = new Request("https://example.com/sync");
    (fallback as unknown as { cf: unknown }).cf = { country: "ZZ" };
    expect(resolveRequestRegion(fallback, { defaultRegion: "eeur" })).toBe("eeur");
  });

  test("countryMap affects static shard selection", () => {
    const request = new Request("https://example.com/sync");
    (request as unknown as { cf: unknown }).cf = { country: "DE", continent: "EU" };
    const shard = selectSyncShard(request, 2, ["enam", "weur"], {
      countryMap: { DE: "weur" },
    });
    expect(shard).toBe(1);
  });

  test("the KV shard map plus countryMap route to the matching region shard", async () => {
    const kv = createFakeKv();
    const map = buildSyncShardMap({
      regions: ["enam", "weur"],
      shardsPerRegion: 1,
    });
    kv.values.set(syncShardMapKey("global"), JSON.stringify(map));
    const seen: Array<{ id: string; locationHint?: string }> = [];
    const namespace = {
      idFromName: (name: string) => name,
      get: (id: string, options?: { locationHint?: string }) => ({
        async fetch() {
          seen.push({ id, locationHint: options?.locationHint });
          return new Response("ok");
        },
      }),
    };
    const worker = createRuntimeWorker(1, ["enam", "weur"]);
    const request = new Request("https://example.com/api/1/sync");
    (request as unknown as { cf: unknown }).cf = { country: "DE", continent: "EU" };
    await worker.fetch(request, {
      VULTRO_SYNC_DO: namespace,
      VULTRO_SYNC_SHARD_MAP: kv,
      VULTRO_SYNC_COUNTRY_MAP: JSON.stringify({ DE: "weur" }),
      VULTRO_SYNC_SHARDS: "1",
    } as any);
    const weur = map.shards.find((entry) => entry.region === "weur")!;
    expect(seen[0]!.id).toBe(weur.name);
    expect(seen[0]!.locationHint).toBe("weur");
  });

  test("resolveSyncRouting parses JSON and colo from env", () => {
    const routing = resolveSyncRouting({
      VULTRO_SYNC_COUNTRY_MAP: JSON.stringify({ de: "weur" }),
      VULTRO_SYNC_REGION_MAP: JSON.stringify({ iad: "enam" }),
      VULTRO_SYNC_DEFAULT_REGION: "apac",
      VULTRO_SYNC_USE_COLO: "true",
    });
    expect(routing).toEqual({
      countryMap: { DE: "weur" },
      regionMap: { IAD: "enam" },
      defaultRegion: "apac",
      useColoAsRegion: true,
    });
  });
});

describe("Worker global-auto routing", () => {
  test("prefers the shard name and region from the KV shard map", async () => {
    const kv = createFakeKv();
    const map = buildSyncShardMap({
      regions: ["enam", "weur"],
      shardsPerRegion: 1,
    });
    kv.values.set(syncShardMapKey("global"), JSON.stringify(map));

    const seen: Array<{ id: string; locationHint?: string; url: string }> = [];
    const namespace = {
      idFromName: (name: string) => name,
      get: (id: string, options?: { locationHint?: string }) => ({
        async fetch(request: Request) {
          seen.push({
            id,
            locationHint: options?.locationHint,
            url: request.url,
          });
          return new Response("ok");
        },
      }),
    };
    const worker = createRuntimeWorker(1, ["enam", "weur"]);
    const response = await worker.fetch(
      new Request("https://example.com/api/1/sync?shard=1"),
      {
        VULTRO_SYNC_DO: namespace,
        VULTRO_SYNC_SHARD_MAP: kv,
        VULTRO_SYNC_SHARDS: "1",
        VULTRO_SYNC_REGIONS: "enam",
      } as any,
    );
    expect(response.status).toBe(200);
    expect(seen[0]!.id).toBe(map.shards[1]!.name);
    expect(seen[0]!.locationHint).toBe(map.shards[1]!.region);
  });
});
