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
 * Runtime composition of `@vultro/runtime-node`.
 *
 * It shares every kernel capability with the Bun adapter (transactions / queries / sync /
 * storage); only these differ:
 * - the SQL driver is `node:sqlite` (built into Node 22+);
 * - the HTTP / WebSocket shell is implemented in `server.ts` with `node:http` + `ws`.
 *
 * The platform-agnostic assembly lives in `@vultro/core/sqlite-runtime`; only the SQL
 * shape conversion module from `@vultro/runtime-bun` is imported here. File storage
 * defaults come from `@vultro/storage-local` (native SQLite + local folder), so the Bun
 * adapter is no longer required and `Bun.SQL` / `Bun.serve` implementations never leak
 * into the Node artifact.
 */
export type NodeRuntime = SqliteRuntime;

/** Options for `createNodeRuntime`. */
export interface NodeRuntimeOptions extends Omit<BunRuntimeOptions, "database"> {
  /**
   * SQLite file path.
   *
   * Defaults to `<dataDir>/data.sqlite`, and to `process.cwd()/.vultro` when `dataDir` is
   * not passed either.
   */
  database?: string;
}

/** Creates the Node runtime (`node:sqlite` + the shared SQLite runtime composition). */
export async function createNodeRuntime(
  options: NodeRuntimeOptions,
): Promise<NodeRuntime> {
  const documentBackends = [options.database, options.postgres, options.mysql].filter(
    (value) => value !== undefined,
  );
  if (documentBackends.length > 1) {
    throw new Error("database / postgres / mysql: pick only one");
  }

  // The Storage factory only describes "where the bytes go"; SQL / prefix / deploymentUrl
  // are injected by the Runtime through StorageContext.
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
      // The MySQL client is owned by the caller; the runtime does not close it.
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
      // The pg client is owned by the caller; the runtime does not close it.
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
