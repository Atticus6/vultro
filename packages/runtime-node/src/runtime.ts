import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BunRuntimeOptions } from "@vultro/runtime-bun";
import { createBunSqlDatabase } from "@vultro/runtime-bun/sql";
import { sqliteStore } from "@vultro/docstore-sqlite";
import "@vultro/docstore-sqlite/runtime";
import { createTimeoutSchedulerDriver } from "@vultro/runtime-bun/scheduler";
import { createSqliteRuntime, type SqliteRuntime } from "@vultro/core/sqlite-runtime";
import { createNodeSql } from "./sql.ts";
import { createNodeStorage } from "./storage.ts";

/**
 * `@vultro/runtime-node` 的运行时组合。
 *
 * 与 Bun 适配层共享全部内核能力（事务 / 查询 / 同步 / 存储），差异只在：
 * - SQL 驱动换成 `node:sqlite`（Node 22+ 内置）；
 * - HTTP / WebSocket 外壳在 `server.ts` 里用 `node:http` + `ws` 实现。
 *
 * 平台无关的装配在 `@vultro/core/sqlite-runtime`；这里只导入
 * `@vultro/runtime-bun` 的 SQL 形状转换模块。文件存储默认值来自
 * `@vultro/storage-local`（原生 SQLite + 本地文件夹），不再依赖 Bun 适配层，
 * 不会把 `Bun.SQL` / `Bun.serve` 等实现带进 Node 产物。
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

  // Storage 工厂只描述「字节放哪里」；SQL / 前缀 / deploymentUrl 由
  // Runtime 通过 StorageContext 注入。
  const docStore = options.docStore ?? sqliteStore();
  const storage = createNodeStorage({
    dataDir: options.dataDir,
    ...(options.blobDir ? { blobDir: options.blobDir } : {}),
    ...(options.blobs ? { blobs: options.blobs } : {}),
  });

  if (options.mysql) {
    const database = docStore.createDatabase?.("node", { mysql: options.mysql });
    if (!database) {
      throw new Error(
        "mysql requires `docStore: mysqlStore()` from @vultro/docstore-mysql",
      );
    }
    return createSqliteRuntime({
      database,
      schema: options.schema,
      modules: options.modules,
      components: options.components,
      deploymentUrl: options.deploymentUrl,
      prefix: options.prefix,
      storage,
      docStore,
      ...(options.mysql ? { mysql: options.mysql } : {}),
      scheduler: createTimeoutSchedulerDriver,
      runtime: "node",
      adminToken: options.adminToken,
      trustLocalhost: options.trustLocalhost,
      // MySQL client 由调用方管理，运行时不负责关闭。
    });
  }

  if (options.postgres) {
    const database = docStore.createDatabase?.("node", {
      postgres: options.postgres,
    });
    if (!database) {
      throw new Error(
        "postgres requires `docStore: pgStore()` from @vultro/docstore-postgres",
      );
    }
    return createSqliteRuntime({
      database,
      schema: options.schema,
      modules: options.modules,
      components: options.components,
      deploymentUrl: options.deploymentUrl,
      prefix: options.prefix,
      storage,
      docStore,
      ...(options.postgres ? { postgres: options.postgres } : {}),
      scheduler: createTimeoutSchedulerDriver,
      runtime: "node",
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
    storage,
    docStore,
    scheduler: createTimeoutSchedulerDriver,
    runtime: "node",
    adminToken: options.adminToken,
    trustLocalhost: options.trustLocalhost,
    closeDatabase: () => sql.close(),
  });
}
