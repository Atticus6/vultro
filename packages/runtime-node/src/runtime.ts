import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BunRuntimeOptions } from "@vultro/runtime-bun";
import { createLocalBlobStore } from "@vultro/runtime-bun/blob-store";
import { createBunSqlDatabase } from "@vultro/runtime-bun/sql";
import { MysqlD1Database, PostgresD1Database, type BlobStore } from "@vultro/core";
import { createSqliteRuntime, type SqliteRuntime } from "@vultro/core/sqlite-runtime";
import { createNodeSql } from "./sql.ts";

/**
 * `@vultro/runtime-node` 的运行时组合。
 *
 * 与 Bun 适配层共享全部内核能力（事务 / 查询 / 同步 / 存储），差异只在：
 * - SQL 驱动换成 `node:sqlite`（Node 22+ 内置）；
 * - HTTP / WebSocket 外壳在 `server.ts` 里用 `node:http` + `ws` 实现。
 *
 * 平台无关的装配在 `@vultro/core/sqlite-runtime`；这里只导入
 * `@vultro/runtime-bun` 的两个**纯适配模块**（SQL 形状转换、本地磁盘 BlobStore），
 * 不会把 `Bun.SQL` / `Bun.serve` 等 Bun 运行时实现带进 Node 产物。
 */
export type NodeRuntime = SqliteRuntime;

/** `createNodeRuntime` 的选项。 */
export interface NodeRuntimeOptions extends Omit<BunRuntimeOptions, "database"> {
  /**
   * SQLite 文件路径。
   *
   * 不传时使用 `<dataDir>/data.sqlite`；`dataDir` 也不传时是
   * `process.cwd()/.vultro`。
   */
  database?: string;
}

/** 创建 Node 运行时（`node:sqlite` + 共享的 SQLite 运行时组合）。 */
export async function createNodeRuntime(
  options: NodeRuntimeOptions,
): Promise<NodeRuntime> {
  const documentBackends = [options.database, options.postgres, options.mysql].filter(
    (value) => value !== undefined,
  );
  if (documentBackends.length > 1) {
    throw new Error("database / postgres / mysql 只能选一个");
  }

  if (options.mysql) {
    return createSqliteRuntime({
      database: new MysqlD1Database(options.mysql),
      schema: options.schema,
      modules: options.modules,
      components: options.components,
      deploymentUrl: options.deploymentUrl,
      prefix: options.prefix,
      blobs: resolveBlobs(options),
      adminToken: options.adminToken,
      trustLocalhost: options.trustLocalhost,
      // MySQL client 由调用方管理，运行时不负责关闭。
    });
  }

  if (options.postgres) {
    return createSqliteRuntime({
      database: new PostgresD1Database(options.postgres),
      schema: options.schema,
      modules: options.modules,
      components: options.components,
      deploymentUrl: options.deploymentUrl,
      prefix: options.prefix,
      blobs: resolveBlobs(options),
      adminToken: options.adminToken,
      trustLocalhost: options.trustLocalhost,
      // pg client 由调用方管理，运行时不负责关闭。
    });
  }

  const databasePath =
    options.database ?? join(options.dataDir ?? ".vultro", "data.sqlite");
  mkdirSync(dirname(databasePath), { recursive: true });

  const sql = createNodeSql(databasePath);
  return createSqliteRuntime({
    database: createBunSqlDatabase(sql),
    schema: options.schema,
    modules: options.modules,
    components: options.components,
    deploymentUrl: options.deploymentUrl,
    prefix: options.prefix,
    blobs: resolveBlobs(options),
    adminToken: options.adminToken,
    trustLocalhost: options.trustLocalhost,
    closeDatabase: () => sql.close(),
  });
}

/**
 * 解析 Node 的文件字节后端。
 *
 * 与 Bun 版规则一致：`"none"` 关闭外部后端，实例原样使用，默认把字节
 * 写到 `<dataDir>/blobs`。这样同一份业务代码在两个运行时上的存储语义相同。
 */
function resolveBlobs(options: NodeRuntimeOptions): BlobStore | undefined {
  if (options.blobs === "none") return undefined;
  if (options.blobs) return options.blobs;

  const defaultRoot = join(options.dataDir ?? ".vultro", "blobs");
  return createLocalBlobStore({ root: options.blobDir ?? defaultRoot });
}
