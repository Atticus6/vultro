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
  test("按连接数扩容并写入 KV shard map", async () => {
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
    // 25 连接 / 每 shard 10 → 至少 3 个 shard，且至少保持 regions 基础数。
    expect(first.map.shards.length).toBeGreaterThanOrEqual(3);
    const stored = parseSyncShardMap(kv.values.get(syncShardMapKey("global")));
    expect(stored?.shards.length).toBe(first.map.shards.length);

    // 持久化：重建 Coordinator 后 GET /map 仍能看到之前的报告。
    const restarted = new Coordinator(state, { VULTRO_SYNC_SHARD_MAP: kv });
    const map = (await (
      await restarted.fetch(new Request("https://coordinator.internal/map"))
    ).json()) as any;
    expect(map.shards.length).toBe(first.map.shards.length);
  });

  test("buildSyncShardMap 分配区域，selectSyncShardFromMap 支持显式 shard", () => {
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

describe("countryMap / regionMap 路由", () => {
  test("country / continent / defaultRegion 优先级", () => {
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

  test("countryMap 影响静态 shard 选择", () => {
    const request = new Request("https://example.com/sync");
    (request as unknown as { cf: unknown }).cf = { country: "DE", continent: "EU" };
    const shard = selectSyncShard(request, 2, ["enam", "weur"], {
      countryMap: { DE: "weur" },
    });
    expect(shard).toBe(1);
  });

  test("KV shard map + countryMap 路由到对应区域 shard", async () => {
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

  test("resolveSyncRouting 从 env 解析 JSON 与 colo", () => {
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

describe("Worker global-auto 路由", () => {
  test("优先使用 KV shard map 的 shard 名称和 region", async () => {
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
