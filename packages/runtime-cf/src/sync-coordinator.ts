/**
 * ============================================================================
 * global-auto SyncCoordinator
 * ============================================================================
 *
 * `global-auto` 拓扑由一个独立的 Durable Object 汇总各 SyncDO shard 的
 * 连接数，并生成持久化 shard map：
 *
 * - SyncDO / 运维脚本通过 `POST /report` 上报 `{ shard, connections, region }`；
 * - Coordinator 把报告写入自己的 SQLite；
 * - 重新计算 shard map，写入 `VULTRO_SYNC_SHARD_MAP` KV；
 * - Worker 每个请求优先读 KV；没有 KV 时通过 `GET /map` 读取 Coordinator。
 *
 * 连接数超过阈值时自动增加 shard；报告是幂等的，重复上报不会重复扩容。
 */

import type {
  DurableObjectStateLike,
  DurableObjectNamespaceLike,
  RuntimeEnv,
} from "./platform.ts";
import type { SqlExecutor } from "@vultro/core";
import { createDurableObjectSqlExecutor } from "@vultro/core";
import {
  buildSyncShardMap,
  parseSyncShardMap,
  resolveSyncRegions,
  syncShardMapKey,
  type SyncRegionHint,
  type SyncShardMap,
  type SyncShardMapKvLike,
  type SyncShardReport,
} from "@vultro/core";

const REPORTS_TABLE = "_vultro_sync_reports";

interface ReportRow {
  shard: number;
  name: string;
  region: string | null;
  connections: number;
  version: number | null;
  updated_at: number;
}

export interface SyncCoordinatorOptions {
  instance?: string;
  regions?: readonly SyncRegionHint[];
  shardsPerRegion?: number;
  targetConnectionsPerShard?: number;
  kvBinding?: string;
}

/** SyncCoordinatorDO 对外的公开契约（只暴露 fetch）。 */
export interface SyncCoordinatorInstance {
  fetch(request: Request): Promise<Response>;
}

/** 创建 SyncCoordinatorDO 类；测试可传入 fake state / env。 */
export function createSyncCoordinatorDO(
  options: SyncCoordinatorOptions = {},
): new (state: DurableObjectStateLike, env: RuntimeEnv) => SyncCoordinatorInstance {
  const instance = options.instance ?? "global";
  const kvBinding = options.kvBinding ?? "VULTRO_SYNC_SHARD_MAP";

  return class VultroSyncCoordinatorDO {
    private readonly reports = new Map<number, SyncShardReport>();
    private readonly sql?: SqlExecutor;

    constructor(
      private readonly state: DurableObjectStateLike,
      private readonly env: RuntimeEnv,
    ) {
      if (state.storage.sql) {
        this.sql = createDurableObjectSqlExecutor(
          state.storage.sql,
          state.storage.transactionSync,
        );
        this.sql.exec(`
          CREATE TABLE IF NOT EXISTS ${REPORTS_TABLE} (
            shard INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            region TEXT,
            connections INTEGER NOT NULL,
            version REAL,
            updated_at REAL NOT NULL
          )
        `);
        for (const row of this.sql.exec<ReportRow>(`SELECT * FROM ${REPORTS_TABLE}`)) {
          this.reports.set(Number(row.shard), {
            shard: Number(row.shard),
            name: row.name,
            ...(row.region ? { region: row.region as SyncRegionHint } : {}),
            connections: Number(row.connections),
            ...(row.version !== null ? { version: Number(row.version) } : {}),
            updatedAt: Number(row.updated_at),
          });
        }
      }
    }

    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname === "/report" && request.method === "POST") {
        const body = (await request.json()) as Partial<SyncShardReport>;
        const shard = Number(body.shard);
        if (!Number.isInteger(shard) || shard < 0) {
          return Response.json({ error: "Invalid shard" }, { status: 400 });
        }
        const report: SyncShardReport = {
          shard,
          name:
            typeof body.name === "string" && body.name !== ""
              ? body.name
              : shard === 0
                ? "global"
                : `sync-${shard}`,
          ...(typeof body.region === "string"
            ? { region: body.region as SyncRegionHint }
            : {}),
          connections: Math.max(0, Number(body.connections ?? 0)),
          ...(body.version !== undefined ? { version: Number(body.version) } : {}),
          updatedAt: Date.now(),
        };
        this.persist(report);
        const map = this.rebuild();
        await this.publish(map);
        return Response.json({ ok: true, map });
      }

      if (url.pathname === "/map" && request.method === "GET") {
        const map = this.rebuild();
        return Response.json(map);
      }

      if (url.pathname === "/rebalance" && request.method === "POST") {
        const map = this.rebuild();
        await this.publish(map);
        return Response.json({ ok: true, map });
      }

      if (url.pathname === "/health") {
        return Response.json({
          ok: true,
          reports: this.reports.size,
          map: this.rebuild(),
        });
      }

      return new Response("Not found", { status: 404 });
    }

    private persist(report: SyncShardReport): void {
      this.reports.set(report.shard, report);
      if (!this.sql) return;
      this.sql.exec(
        `INSERT INTO ${REPORTS_TABLE}
           (shard, name, region, connections, version, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(shard) DO UPDATE SET
           name = excluded.name,
           region = excluded.region,
           connections = excluded.connections,
           version = excluded.version,
           updated_at = excluded.updated_at`,
        report.shard,
        report.name ?? "",
        report.region ?? null,
        report.connections,
        report.version ?? null,
        report.updatedAt ?? Date.now(),
      );
    }

    private rebuild(): SyncShardMap {
      return buildSyncShardMap({
        regions: resolveSyncRegions(this.env.VULTRO_SYNC_REGIONS, options.regions ?? []),
        shardsPerRegion:
          options.shardsPerRegion ?? Number(this.env.VULTRO_SYNC_SHARDS_PER_REGION ?? 1),
        targetConnectionsPerShard:
          options.targetConnectionsPerShard ??
          Number(this.env.VULTRO_SYNC_TARGET_CONNECTIONS ?? 500),
        reports: [...this.reports.values()],
      });
    }

    private async publish(map: SyncShardMap): Promise<void> {
      const kv = this.env[kvBinding] as SyncShardMapKvLike | undefined;
      if (!kv || typeof kv.put !== "function") return;
      await kv.put(syncShardMapKey(instance), JSON.stringify(map));
    }
  };
}
