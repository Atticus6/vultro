/**
 * ============================================================================
 * @vultro/runtime-bun
 * ============================================================================
 *
 * Bun runtime adapter layer for `@vultro/core`.
 *
 * It differs from `@vultro/runtime-cf` only in the "platform shell"; the kernel is
 * identical:
 *
 * | Capability       | Cloudflare              | Bun                            |
 * | ---------------- | ----------------------- | ------------------------------ |
 * | HTTP             | Worker `fetch`          | `Bun.serve`                    |
 * | Storage          | DO SQLite / D1          | `Bun.SQL` + SQLite file        |
 * | Transaction order| single DO instance      | in-process Mutex (single proc) |
 * | WebSocket        | `WebSocketPair`         | `server.upgrade`               |
 * | Scheduled jobs   | DO `alarm`              | `setTimeout` (SchedulerDriver) |
 * | Sync engine      | `SyncEngine` (core)     | the same `SyncEngine`          |
 *
 * Because the sync protocol, transactions and the query engine all live in core, this
 * layer only does three things:
 * 1. adapt `Bun.SQL` into core's async storage backend;
 * 2. hand HTTP requests to core's `createHttpApi`;
 * 3. hand WebSocket connections to core's `SyncEngine`.
 *
 * A single process is naturally equivalent to "one shard", so CF's shard / region routing
 * is not needed.
 */

import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  SyncEngine,
  isLocalHost,
  syncSocketDataToString,
  type BlobStore,
  type D1DatabaseLike,
  type DocStoreBackend,
  type PostgresClientLike,
  type MysqlClientLike,
  type SyncConnection,
} from "@vultro/core";
import type { StorageFactory } from "@vultro/core/storage";
import { sqliteStore } from "@vultro/docstore-sqlite";
import "@vultro/docstore-sqlite/runtime";
import { createSqliteRuntime, type SqliteRuntime } from "@vultro/core/sqlite-runtime";
import { createBunSqlDatabase, type BunSqlLike } from "./sql.ts";
import { createTimeoutSchedulerDriver } from "./scheduler.ts";
import { createBunStorage } from "./storage.ts";
import { installBunWasmFetch } from "./wasm-fetch.ts";

/** The minimal capability a Bun WebSocket connection needs. */
export interface BunSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

/** Options for `createBunRuntime`. */
export interface BunRuntimeOptions {
  /** The user schema (the return value of `defineSchema()`). */
  schema?: unknown;
  /** Function module map: `{ messages: import * as messages }`. */
  modules: Record<string, unknown>;
  /** Mounted Convex components. */
  components?: Record<string, unknown>;
  /**
   * Data directory. **Recommended usage**: keep all application data (SQLite, file bytes)
   * here, so backing up one directory backs up everything.
   *
   * Directory layout (with the default local-disk backend):
   *
   * ```text
   * <dataDir>/
   *   data.sqlite                    # documents, metadata, execution logs
   *   blobs/
   *     objects/<storageId>          # file bytes
   *     objects/<storageId>.meta.json
   * ```
   *
   * The directory is created when missing. Mutually exclusive with `database`.
   */
  dataDir?: string;
  /**
   * SQLite database.
   *
   * Pass a `Bun.SQL` instance, or a file path directly (it is opened with `Bun.SQL`).
   *
   * Passing a **directory** (recommended) creates `data.sqlite` inside it; passing a file
   * path only affects the database itself, and the default file-byte directory falls back
   * to `<directory containing the file>/blobs`. Mutually exclusive with `dataDir`.
   */
  database?: BunSqlLike | string;
  /**
   * Use Postgres (Neon) as the document store.
   *
   * Mutually exclusive with `database`; providing it disables local SQLite. Clients from
   * `pg` / `postgres` both satisfy `PostgresClientLike`, and the caller owns the
   * connection lifecycle.
   */
  postgres?: PostgresClientLike;
  /**
   * Use MySQL / TiDB as the document store.
   *
   * One of `database` / `postgres` / `mysql`; providing it disables local SQLite. A
   * `mysql2/promise` connection satisfies `MysqlClientLike`, and the caller owns the
   * connection lifecycle.
   */
  mysql?: MysqlClientLike;
  /**
   * Custom file storage factory; defaults to Bun's default (native SQLite + local folder).
   *
   * The generated entry injects it from a selector such as `storage: s3Storage()` in
   * `vultro.config.ts`; embedded callers may pass a factory directly.
   */
  storage?: StorageFactory;
  /** Document store backend selector; defaults to the local SQLite adapter path. */
  docStore?: DocStoreBackend;
  /** Public deployment address, used by `ctx.storage.getUrl()` to return absolute URLs. */
  deploymentUrl?: string;
  /**
   * API route prefix, for example `"/v"`. An empty string means no prefix.
   *
   * Once configured the runtime handles two things automatically, so applications do
   * **not** have to concatenate anything:
   *
   * 1. the URLs returned by `ctx.storage.getUrl()` / `generateUploadUrl()` carry the prefix;
   * 2. `createBunHandler` strips the prefix from the incoming path before the kernel sees it.
   *
   * The kernel still sees the original `/api/...` path, so code under `convex/` needs no
   * changes.
   */
  prefix?: string;
  /**
   * Where file bytes are stored. **Local disk by default** (internally
   * `createLocalBlobStore` with the `<dataDir>/blobs` directory), so real file storage works
   * out of the box without configuring object storage first.
   *
   * Only two kinds of values are accepted:
   *
   * - omitted (default): `createLocalBlobStore({ root: <dataDir>/blobs })`;
   * - `"none"`: bytes live only as base64 copies in SQLite (matching Cloudflare without
   *   R2), suitable for "files are tiny, one less directory please";
   * - a `BlobStore` instance: any backend. Use `createS3BlobStore({...})` for S3 /
   *   MinIO, or `createLocalBlobStore({ root })` for another directory.
   *
   * Metadata always stays in SQLite, so switching backends does not affect the registered
   * file list; but **old files are not migrated automatically**, and their bytes become
   * unreadable after the switch (it falls back to the SQLite copy, or returns 404 when
   * dual writes were never enabled).
   *
   * ```ts
   * import { createS3BlobStore } from "@vultro/runtime-bun";
   *
   * // Default: local disk, both SQLite and file bytes under dataDir
   * await createBunRuntime({ modules, dataDir: ".vultro" });
   *
   * // S3 (AWS or MinIO): construct the adapter explicitly
   * await createBunRuntime({
   *   modules,
   *   dataDir: ".vultro",
   *   blobs: createS3BlobStore({
   *     bucket: "my-bucket",
   *     region: "us-east-1",
   *     accessKeyId: process.env.S3_KEY!,
   *     secretAccessKey: process.env.S3_SECRET!,
   *   }),
   * });
   *
   * // Local disk in another directory
   * await createBunRuntime({
   *   modules,
   *   dataDir: ".vultro",
   *   blobs: createLocalBlobStore({ root: "/data/blobs" }),
   * });
   * ```
   */
  blobs?: "none" | BlobStore;
  /**
   * Root directory of the default local-disk backend. Defaults to `<dataDir>/blobs`.
   *
   * Superseded by `blobs: createLocalBlobStore({ root })`; kept for backward compatibility.
   */
  blobDir?: string;
  /**
   * Admin token for the system UDFs.
   *
   * When it is not set, localhost is **not** trusted automatically: the request hostname
   * comes from a forgeable Host header, and using it to determine the origin is a security
   * hole. Local development relies on `context.local` from `handle()`, which
   * `createBunHandler` derives from `server.requestIP()`.
   */
  adminToken?: string;
  /**
   * Whether "local connections" may reach the system endpoints without a token. Defaults
   * to `true`.
   *
   * It is open by default because in a direct-connection setup `server.requestIP()` reports
   * the real remote address, so public clients are never mistaken for local ones.
   *
   * **Reverse proxy setup**: behind a same-host proxy such as nginx / Caddy the socket
   * address is always `127.0.0.1`, so public requests would be misclassified as local. To
   * prevent that, `isLocalPeer()` rejects the local classification outright whenever a
   * forwarding header (`x-forwarded-for` / `x-real-ip` / `forwarded`) is present, instead
   * of trusting the socket address.
   *
   * If the proxy does not write forwarding headers, or the deployer wants to switch local
   * token-less access off **entirely**, set this to `false` — the system endpoints then
   * require `adminToken`.
   */
  trustLocalhost?: boolean;
}

/**
 * Runtime composition result.
 *
 * Shares the `SqliteRuntime` shape with Node (see `@vultro/core/sqlite-runtime`); only
 * the SQL driver used at creation time differs.
 */
export type BunRuntime = SqliteRuntime;

/**
 * Creates a Bun runtime.
 *
 * The platform-agnostic assembly (document store / HTTP API / sync engine) lives in
 * `@vultro/core/sqlite-runtime`; this function only resolves `Bun.SQL` and the local-disk
 * BlobStore into the interfaces core expects.
 */
export async function createBunRuntime(options: BunRuntimeOptions): Promise<BunRuntime> {
  // Compatibility with `password-hash-wasm` and other packages that import `.wasm` directly (Convex Auth depends on it).
  installBunWasmFetch();
  const documentBackends = [options.database, options.postgres, options.mysql].filter(
    (value) => value !== undefined,
  );
  if (documentBackends.length > 1) {
    throw new Error("database / postgres / mysql: pick only one");
  }

  const resolved = resolveDataDir(options);
  // The Storage factory only describes "where the bytes go"; SQL / D1 / prefix /
  // deploymentUrl are all injected by the Runtime through StorageContext, so they are not
  // computed twice.
  const docStore = options.docStore ?? sqliteStore();
  const storage =
    options.storage ??
    createBunStorage({
      dataDir: resolved.dir,
      ...(options.blobDir ? { blobDir: options.blobDir } : {}),
      ...(options.blobs ? { blobs: options.blobs } : {}),
    });

  if (options.mysql) {
    const database = docStore.createDatabase?.("bun", { mysql: options.mysql });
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
      mysql: options.mysql,
      scheduler: createTimeoutSchedulerDriver,
      runtime: "bun",
      adminToken: options.adminToken,
      trustLocalhost: options.trustLocalhost,
      // The MySQL client is owned by the caller; the runtime does not close it.
    });
  }

  if (options.postgres) {
    const database = docStore.createDatabase?.("bun", {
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
      postgres: options.postgres,
      scheduler: createTimeoutSchedulerDriver,
      runtime: "bun",
      adminToken: options.adminToken,
      trustLocalhost: options.trustLocalhost,
      // The pg client is owned by the caller; the runtime does not close it.
    });
  }

  const sql = resolveSql(resolved.database);
  return createSqliteRuntime({
    database: createBunSqlDatabase(sql),
    schema: options.schema,
    modules: options.modules,
    components: options.components,
    deploymentUrl: options.deploymentUrl,
    prefix: options.prefix,
    storage,
    docStore: docStore,
    scheduler: createTimeoutSchedulerDriver,
    runtime: "bun",
    adminToken: options.adminToken,
    trustLocalhost: options.trustLocalhost,
    closeDatabase: () => sql.close(),
  });
}

/**
 * Normalizes `dataDir` / `database` into "data directory + database file".
 *
 * Supported inputs:
 *
 * - `dataDir: ".vultro"` -> directory `.vultro`, database `.vultro/data.sqlite`;
 * - `database: ".vultro"` (a directory that does not exist) -> the same;
 * - `database: ".vultro/data.sqlite"` (a file) -> directory `.vultro`;
 * - `database: ":memory:"` -> in-memory database, no directory;
 * - neither -> defaults to `.vultro/data.sqlite` (relative to cwd).
 *
 * Whether a path is a directory or a file cannot be decided from the suffix alone: users
 * may use `.sqlite3` / `.db3` or even a database file with no suffix. The rule here is —
 * **an existing path is always treated as a file**; only a non-existent path without a
 * database suffix is treated as a directory.
 */
function resolveDataDir(options: BunRuntimeOptions): {
  database: BunSqlLike | string;
  dir: string | undefined;
} {
  if (options.dataDir) {
    // An explicit dataDir wins; in that case database may only be an in-memory instance
    // (a file path would conflict with dataDir).
    if (typeof options.database === "string") {
      throw new Error(
        "Do not pass a database file path together with dataDir; pick only one",
      );
    }
    return {
      database: options.database ?? join(options.dataDir, "data.sqlite"),
      dir: options.dataDir,
    };
  }

  const database = options.database;
  // Neither was passed: fall back to a default data directory so undefined is never
  // treated as a SQL instance downstream (that would throw "undefined is not an object"
  // in `close()` / initialization).
  if (database === undefined) {
    const dir = join(process.cwd(), ".vultro");
    return { database: join(dir, "data.sqlite"), dir };
  }
  // In-memory instance / explicitly passed SQL client: no directory concept.
  if (typeof database !== "string") {
    return { database, dir: undefined };
  }

  const path = database.startsWith("file://") ? database.slice(7) : database;
  // `:memory:` is a special SQLite marker and must be passed to the driver verbatim.
  // Treating it as a directory would build `:memory:/data.sqlite` and turn the in-memory
  // database into an on-disk one.
  if (path === ":memory:") {
    return { database, dir: undefined };
  }

  // An existing path is always a file — even when the suffix is not `.sqlite` / `.db`.
  // Otherwise `existing.sqlite3` would be treated as a directory and `mkdirSync` would
  // fail with EEXIST.
  if (existsSync(path) && statSync(path).isFile()) {
    return { database, dir: dirname(resolve(path)) };
  }
  // A database suffix means a file (which may not exist yet).
  if (/\.(sqlite3?|db3?)$/i.test(path)) {
    return { database, dir: dirname(resolve(path)) };
  }
  // Everything else is a directory: the database file name is always `data.sqlite`.
  return { database: join(path, "data.sqlite"), dir: path };
}

/** Normalizes a `Bun.SQL` instance or a file path into an instance. */
function resolveSql(database: BunSqlLike | string): BunSqlLike {
  if (typeof database !== "string") return database;
  // Bun.SQL's sqlite adapter: the `sqlite://` prefix plus an absolute path.
  const path = database.startsWith("file://") ? database.slice(7) : database;
  // `:memory:` is a special SQLite marker: nothing is written to disk and no directory is needed.
  if (path === ":memory:") {
    const BunSql = (
      globalThis as { Bun?: { SQL?: new (options: unknown) => BunSqlLike } }
    ).Bun?.SQL;
    if (!BunSql) {
      throw new Error("Bun.SQL is not available in this runtime");
    }
    return new BunSql({ url: "sqlite://:memory:", adapter: "sqlite" });
  }
  // SQLite reports SQLITE_CANTOPEN when the directory is missing. Data directories (such
  // as `.vultro/`) are usually created at runtime, so create it here to keep the first
  // launch from failing.
  const dir = dirname(resolve(path));
  if (dir) mkdirSync(dir, { recursive: true });
  const url = `sqlite://${path}`;
  const BunSql = (globalThis as { Bun?: { SQL?: new (options: unknown) => BunSqlLike } })
    .Bun?.SQL;
  if (!BunSql) {
    throw new Error("Bun.SQL is not available in this runtime");
  }
  return new BunSql({ url, adapter: "sqlite" });
}

/** Attaches a Bun WebSocket connection to the sync engine. */
export function attachBunSocket(
  sync: SyncEngine,
  ws: BunSocketLike,
  options: { local?: boolean } = {},
): SyncConnection {
  const connection = sync.attach(ws, options);
  return connection;
}

// `isLocalHost` only checks the string form of a local hostname and is suitable for
// display / logging. Use `isLocalPeer` from `handler.ts` (based on the real remote
// address) to decide whether a connection is trusted.
export { syncSocketDataToString, isLocalHost };
export type { D1DatabaseLike };
