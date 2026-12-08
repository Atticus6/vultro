import {
  SyncEngine,
  createHttpApi,
  createRuntimeGraph,
  type BlobStore,
  type D1DatabaseLike,
  type HttpApi,
  type Runtime,
  type SchemaInfo,
  type StorageFactory,
} from "./index.ts";
import type {
  DocStoreBackend,
  DocStoreRuntime,
  MysqlClientLike,
  PostgresClientLike,
} from "./docstore.ts";
import type { SchedulerDriver, SchedulerDriverFactory } from "./scheduler-driver.ts";

/**
 * ============================================================================
 * Shared composition for the SQLite-family runtimes
 * ============================================================================
 *
 * The Bun and Node adapters differ only in the "SQL driver" and the "HTTP shell":
 * - Bun uses `Bun.SQL` + `Bun.serve`;
 * - Node uses `node:sqlite` + `node:http`.
 *
 * The wiring for transactions, the query engine, the HTTP API, the sync engine
 * and file storage is identical. Keeping it in a core subpath (not exported from
 * the `@vultro/core` main entry) lets both adapters share a single
 * implementation while preventing the Cloudflare Worker build from pulling this
 * "local SQLite" code into its output.
 *
 * This module imports nothing from `Bun.*` / `node:*`: the database is passed
 * in as a `D1DatabaseLike`, the byte backend as a `BlobStore`, and the database
 * is closed through the `closeDatabase` callback. It therefore stays
 * platform-agnostic.
 */

/** Options for `createSqliteRuntime`. */
export interface SqliteRuntimeOptions {
  /** Asynchronous SQL driver already adapted to the core `D1DatabaseLike`. */
  database: D1DatabaseLike;
  /** The user schema (the return value of `defineSchema()`). */
  schema?: unknown;
  /** Function module map: `{ messages: import * as messages }`. */
  modules: Record<string, unknown>;
  /** Mounted Convex components. */
  components?: Record<string, unknown>;
  /** Public deployment URL, used so `ctx.storage.getUrl()` returns absolute URLs. */
  deploymentUrl?: string;
  /** API route prefix, for example `"/v"`; an empty string means no prefix. */
  prefix?: string;
  /**
   * File storage factory; the runtime package supplies the default (native
   * SQLite + local folder).
   *
   * When `storage` is given, `blobs` is ignored; the field is kept for tests and
   * embedded callers.
   */
  storage?: StorageFactory;
  /**
   * Document store backend selector (`pgStore()` / `mysqlStore()` and friends).
   *
   * When omitted, the default D1 adapter path (a native SQLite file) is used.
   */
  docStore?: DocStoreBackend;
  /** Postgres client; required by the external docstore backend `create()`. */
  postgres?: PostgresClientLike;
  /** MySQL client; required by the external docstore backend `create()`. */
  mysql?: MysqlClientLike;
  /** The current runtime; passed to the backend package as `create(runtime, context)`. */
  runtime?: DocStoreRuntime;
  /** File byte backend; only used when `storage` is not provided. */
  blobs?: BlobStore;
  /** Admin token for the system UDFs. */
  adminToken?: string;
  /** Whether loopback requests may reach system endpoints without a token; defaults to true. */
  trustLocalhost?: boolean;
  /** Closes the underlying database connection; supplied by the adapter (`Bun.SQL` / `node:sqlite`). */
  closeDatabase?: () => Promise<void>;
  /**
   * Platform scheduler driver; supplied by the runtime package.
   *
   * - Bun / Node: `createTimeoutSchedulerDriver` (`setTimeout`);
   * - Cloudflare / Cloud: the DO alarm driver;
   * - Omitted: cron is only synced and scheduled jobs are only persisted, with
   *   no automatic execution (tests and embedded scenarios can call
   *   `runDueScheduledJobs()` manually).
   */
  scheduler?: SchedulerDriverFactory;
}

/** The result of composing the runtime. */
export interface SqliteRuntime {
  /** The underlying Runtime, accessible directly for tests and advanced use. */
  runtime: Runtime;
  /** Convex HTTP API (`(request) => Promise<Response>`). */
  http: HttpApi;
  /** Sync engine; the WebSocket handler drives it directly. */
  sync: SyncEngine;
  /** Whether loopback requests may reach system endpoints without a token. */
  trustLocalhost: boolean;
  /** Handles one HTTP request. */
  handle(request: Request, context?: { local?: boolean }): Promise<Response>;
  /** Waits for asynchronous backends (SQLite writes) to be persisted. */
  flush(): Promise<void>;
  /** Closes the underlying database connection. */
  close(): Promise<void>;
  /** The normalized route prefix (`""` means no prefix). */
  prefix: string;
}

/**
 * Creates a local runtime backed by asynchronous SQLite.
 *
 * The assembly order matches the Cloudflare version: build the async document
 * store first, then the Runtime graph, and finally wire up HTTP and the sync
 * engine. All three runtimes therefore share the same startup semantics.
 */
export async function createSqliteRuntime(
  options: SqliteRuntimeOptions,
): Promise<SqliteRuntime> {
  // Normalize the prefix and append it to deploymentUrl as well, so URLs
  // returned by `ctx.storage.getUrl()` already flow through the handler and the
  // application does not have to join them manually.
  const prefix = normalizePrefix(options.prefix ?? "");
  const deploymentUrl = withPrefix(options.deploymentUrl, prefix);

  if (!options.docStore) {
    throw new Error(
      "createSqliteRuntime requires a docStore backend (e.g. sqliteStore() from @vultro/docstore-sqlite)",
    );
  }
  // The driver can only be created once the Runtime exists (it needs to call
  // runDue back), but onSchedule during construction also needs a stable
  // target, so capture the driver in a variable first.
  let schedulerDriver: SchedulerDriver | undefined;
  const runtime = createRuntimeGraph({
    // `sql` is never used by the DocumentStore on the async backend, but several
    // internal Runtime services (execution logs / usage limits / project) still
    // need it. Pass a placeholder executor that throws lazily so accidental use
    // of the synchronous path fails loudly.
    sql: createUnavailableSql(),
    schema: options.schema,
    modules: options.modules,
    components: options.components as never,
    docStore: options.docStore,
    ...(options.postgres ? { postgres: { client: options.postgres } } : {}),
    ...(options.mysql ? { mysql: { client: options.mysql } } : {}),
    runtime: options.runtime,
    backend: "d1",
    d1: options.database,
    deploymentUrl,
    // When deploymentUrl is empty, storage URLs use the relative prefix `/v1/_storage/...`.
    prefix: prefix || undefined,
    storage: options.storage,
    blobs: options.blobs,
    // Hand new scheduled job / cron times to the platform driver; without a
    // driver keep the old behavior (persist only, no automatic wake-up).
    onSchedule: (runAt) => {
      void schedulerDriver?.schedule(runAt);
    },
  });

  // Every in-memory cache of the D1 backend must be restored from the database.
  await runtime.loadBackends();

  if (options.scheduler) {
    schedulerDriver = options.scheduler({
      nextRun: () => runtime.nextScheduledRun(),
      runDue: () => runtime.runDueScheduledJobs(),
    });
    await schedulerDriver.start();
  }

  const http = createHttpApi(runtime, { adminToken: options.adminToken });

  const sync = new SyncEngine({
    // Single process: the sync engine calls the same http API directly, without
    // going through the network.
    transactor: { fetch: (request: Request) => http(request) },
    adminToken: options.adminToken,
    // The local runtime has no DO alarm, so Ping is scheduled with setTimeout.
    schedulePing: (runAt) => {
      const delay = Math.max(0, runAt - Date.now());
      const timer = setTimeout(() => {
        sync.ping();
      }, delay);
      // Never keep the process alive.
      (timer as unknown as { unref?: () => void }).unref?.();
    },
  });

  // Broadcast to all subscribers after a commit.
  //
  // This is essential for live subscriptions: the Cloudflare version has
  // VultroDO notify SyncDO via `onCommit`, while the local version has no
  // separate DO, so the commit version must be forwarded to the `SyncEngine`
  // in-process. Otherwise WebSocket subscriptions never see updates after a
  // mutation.
  runtime.setCommitListener?.((version: number) => {
    void sync.notify(version);
  });

  return {
    runtime,
    http,
    sync,
    prefix,
    trustLocalhost: options.trustLocalhost !== false,
    async handle(request: Request, context: { local?: boolean } = {}): Promise<Response> {
      const response = await http(request, { local: context.local });
      // Queries do not trigger flushBackends; persist the execution logs before
      // returning so Project Usage / usage limits survive a process restart.
      await runtime.flushExecutionLogs();
      return response;
    },
    async flush(): Promise<void> {
      await runtime.flushBackends();
      await runtime.flushExecutionLogs();
    },
    async close(): Promise<void> {
      // Stop the driver first so no timer fires after the database is closed.
      await schedulerDriver?.dispose?.();
      schedulerDriver = undefined;
      await runtime.flushBackends();
      await options.closeDatabase?.();
    },
  };
}

/**
 * Normalizes the prefix into the `/xxx` form.
 *
 * Accepts `"v"` / `"/v"` / `"/v/"` and always produces `/v`; an empty string is
 * returned unchanged.
 */
export function normalizePrefix(prefix: string): string {
  const trimmed = prefix.trim().replace(/^\/+|\/+$/g, "");
  return trimmed ? `/${trimmed}` : "";
}

/**
 * Appends the prefix to deploymentUrl (idempotent).
 *
 * Returns the value unchanged when it already carries the prefix, so repeated
 * configuration does not produce `/v/v`.
 */
export function withPrefix(
  deploymentUrl: string | undefined,
  prefix: string,
): string | undefined {
  if (!deploymentUrl || !prefix) return deploymentUrl;
  const base = deploymentUrl.replace(/\/+$/, "");
  if (base === prefix || base.endsWith(prefix)) return base;
  return `${base}${prefix}`;
}

/**
 * Placeholder implementation of the synchronous SQL executor.
 *
 * On asynchronous backends (D1 / Bun.SQL / node:sqlite) all document reads and
 * writes go through `storeFactory`, so synchronous SQL is only reached through
 * misuse. Throw explicitly here to prevent a silent wrong path.
 */
function createUnavailableSql() {
  return {
    exec(): never {
      throw new Error(
        "Synchronous SQL is not available in this runtime; use the async document store",
      );
    },
  };
}
