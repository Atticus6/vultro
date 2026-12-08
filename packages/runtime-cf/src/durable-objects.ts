import { createJwksVerifier, type TokenVerifier } from "@vultro/core";
import { createHttpApi, type HttpApi } from "@vultro/core";
import { createRuntimeWorker } from "./worker.ts";
import type {
  DurableObjectNamespaceLike,
  DurableObjectStateLike,
  RuntimeEnv,
} from "./platform.ts";
import type { RuntimeOptions, SchedulerDriver } from "@vultro/core";
import { Runtime } from "@vultro/core";
import { HttpVectorizeIndex, type VectorizeIndexLike } from "@vultro/core";
import { createRuntimeGraph, type ComponentDefinitionInput } from "@vultro/core";
import { AsyncCachedDocumentStore } from "@vultro/core";
import { ShardedAsyncDocumentStore } from "@vultro/docstore-d1/sharded";
import { sqliteStore } from "@vultro/docstore-sqlite";
import "@vultro/docstore-sqlite/runtime";
import type { PostgresClientLike } from "@vultro/core";
import type { MysqlClientLike } from "@vultro/core";
import { createDurableObjectSqlExecutor } from "@vultro/core";
import {
  decodeU64,
  encodeU64,
  initialVersion,
  type ActionResponseMessage,
  type ClientMessage,
  type ModifyQuerySetMessage,
  type MutationResponseMessage,
  type QueryResultModification,
  type ServerMessage,
  type SyncVersion,
  type TransitionMessage,
} from "@vultro/core";
import { SyncEngine, type SyncConnection } from "@vultro/core";
import {
  resolveSyncRegions,
  resolveSyncShardCount,
  resolveSyncShardMapFromEnv,
  syncShardName,
  syncShardNames,
  syncShardRegion,
  type SyncRegionHint,
} from "@vultro/core";
import type { BlobStore, StorageFactory } from "@vultro/core/storage";
import type { DocStoreBackend } from "@vultro/core/docstore";
import type { R2BucketLike, R2StorageOptions } from "@vultro/storage-r2";
import { createCloudflareStorage } from "./storage.ts";
import { createAlarmSchedulerDriver } from "./scheduler.ts";
import {
  D1DeploymentStore,
  type D1DatabaseLike,
  type D1DeploymentSummary,
} from "@vultro/core";
import type { DocumentStore } from "@vultro/core";

/**
 * ============================================================================
 * Cloudflare Durable Object implementation
 * ============================================================================
 *
 * Overall structure (mirrors Concave's Cloudflare deployment topology):
 *
 *   browser / Convex client
 *          │
 *          ├── /api/query|mutation|action ──► VultroDO (transactions + storage)
 *          │
 *          └── /api/<version>/sync (WS) ────► VultroSyncDO (subscriptions + broadcast)
 *                                                    │
 *                                                    └── internal query calls VultroDO
 *
 * VultroDO:
 *   - the real "transaction engine": every write is committed serially through it;
 *   - owns the DocumentStore and the function runtime;
 *   - notifies VultroSyncDO through `onCommit` after a commit.
 *
 * VultroSyncDO:
 *   - manages WebSocket connections, the query set of each connection and the sync version;
 *   - re-runs subscribed queries after a commit notification and pushes Transitions to clients;
 *   - forwards mutation/action calls a client makes over WebSocket to VultroDO.
 */

interface VultroDOOptions {
  schema?: unknown;
  modules: Record<string, unknown>;
  /**
   * Public address of the deployment, used for storage URLs / upload URLs.
   * When not configured, `VULTRO_DEPLOYMENT_URL` is read, falling back to relative paths.
   */
  deploymentUrl?: string;
  /**
   * Adds a common prefix to every Worker route, for example `"/v"`.
   *
   * The prefix is stripped **only at the Worker handler layer** before forwarding, so
   * the kernel (HTTP API, sync protocol, `/_storage/*`) still sees the original path —
   * the Convex client request format, upload / download URLs and system UDFs need no
   * changes at all.
   *
   * Use case: hosting several deployments under one domain / sharing a Worker with
   * other services.
   *
   * Once configured, the URLs returned by `ctx.storage.getUrl()` /
   * `generateUploadUrl()` automatically carry the prefix; applications do not need to
   * concatenate it themselves.
   */
  prefix?: string;
  /** Mounted Convex components (schema + modules passed explicitly). */
  components?: Record<string, ComponentDefinitionInput>;
  /**
   * File storage factory; usually injected by the entry generated from
   * `storage: r2Storage()` in the config. Defaults to DO SQLite / D1 + R2 when omitted.
   */
  storage?: StorageFactory;
  /**
   * File byte backend (any `BlobStore`, for example S3).
   *
   * Mutually exclusive with `r2`; `blobs` takes precedence. On Cloudflare R2 is
   * usually used directly; pass this when files must be written to an external S3.
   */
  blobs?: BlobStore;
  /** R2 file content backend; the `VULTRO_R2` binding is read when not configured. */
  r2?: R2StorageOptions;
  /** D1 deployment persistence; the `VULTRO_D1` binding is read when not configured. */
  d1?: { database: D1DatabaseLike; key?: string };
  /** D1 database list for the sharded docstore; may also be derived from VULTRO_D1_SHARD_COUNT. */
  d1Shards?: D1DatabaseLike[];
  /** Shard count for the sharded docstore; binding names are VULTRO_D1_0..N-1. */
  d1ShardCount?: number;
  /** Postgres document store client (injected by the app / custom entry point). */
  postgres?: {
    client?: PostgresClientLike;
    createClient?: (env: RuntimeEnv) => PostgresClientLike;
  };
  /** MySQL document store client (injected by the app / custom entry point). */
  mysql?: {
    client?: MysqlClientLike;
    createClient?: (env: RuntimeEnv) => MysqlClientLike;
  };
  /**
   * Document store backend: `sqlite` (default) or `d1`.
   *
   * The `d1` mode keeps documents directly in D1 (in-memory read cache + asynchronous
   * batched writes) and no longer write-throughs deployment snapshots; scheduler /
   * storage still use DO SQLite.
   */
  docstore?: "sqlite" | "d1" | "sharded" | "postgres" | "mysql";
  /** Document store backend selector; takes precedence over `docstore` / `storeFactory` when provided. */
  docStore?: DocStoreBackend;
  /** SyncDO sharding / region affinity configuration. */
  sync?: {
    shards?: number;
    regions?: SyncRegionHint[];
    /** `single` / `global-auto`; global-auto needs the Coordinator + shard-map KV. */
    topology?: "single" | "global-auto";
    shardsPerRegion?: number;
    targetConnectionsPerShard?: number;
    countryMap?: Record<string, string>;
    regionMap?: Record<string, string>;
    defaultRegion?: string;
    useColoAsRegion?: boolean;
  };
  /** External Cloudflare Vectorize; the VULTRO_VECTORIZE binding is read when not configured. */
  vectorize?: {
    index: VectorizeIndexLike;
    namespace?: string;
  };
  /** Cloudflare configuration for custom domain verification / binding; reads VULTRO_CLOUDFLARE_* by default. */
  cloudflare?: {
    apiToken?: string;
    accountId?: string;
    zoneId?: string;
    workerName?: string;
    databaseId?: string;
    aiGatewayId?: string;
    apiBase?: string;
  };
  /** Cloud team / billing endpoints; reads VULTRO_CLOUD_* by default. */
  cloudAccount?: {
    teamName?: string;
    projectName?: string;
    billingUrl?: string;
    apiToken?: string;
  };
  /** JWT verification config; `ctx.auth.getUserIdentity()` returns null when not configured. */
  auth?: {
    jwksUri?: string;
    domain?: string;
    issuer?: string;
    audience?: string | string[];
  };
}

const TRANSACTOR_INSTANCE_NAME = "global";

/**
 * Durable Object constructor contract returned by createRuntime.
 *
 * Private fields of an anonymous class cannot appear in `.d.ts` (TS4094); only `fetch`
 * is public, so an explicit interface describes the constructor signature and the
 * public methods.
 */
export interface VultroDurableObjectClass {
  new (
    state: DurableObjectStateLike,
    env: RuntimeEnv,
  ): {
    fetch(request: Request): Promise<Response>;
  };
}

/** Shape returned by createRuntime: the two DO classes and the default Worker handler. */
export interface VultroRuntime {
  VultroDO: VultroDurableObjectClass;
  VultroSyncDO: VultroDurableObjectClass;
  worker: ReturnType<typeof createRuntimeWorker>;
}

/**
 * Creates a complete Cloudflare runtime composition.
 *
 * The return value can be used directly as the Worker entry:
 *
 * ```ts
 * const runtime = createRuntime({ schema, modules: { messages } });
 * export const { VultroDO, VultroSyncDO } = runtime;
 * export default runtime.worker;
 * ```
 */
export function createRuntime(options: VultroDOOptions): VultroRuntime {
  /**
   * Transactional Durable Object.
   *
   * Every DO instance owns its own SQLite storage, but the play apps currently use a
   * single instance named "global" so that transaction commits are globally ordered.
   */
  class VultroDO {
    private readonly runtime: Runtime;
    private readonly scheduler: SchedulerDriver;
    private readonly http: HttpApi;
    private readonly state: DurableObjectStateLike;
    private readonly env: RuntimeEnv;
    private readonly d1?: D1DeploymentStore;
    private readonly d1Direct?: AsyncCachedDocumentStore | ShardedAsyncDocumentStore;
    private readonly d1Mode: "none" | "snapshot" | "document";
    private readonly externalSqlMode: boolean;
    /** Number of SyncDO shards for the current deployment. */
    private readonly syncShardCount: number;
    /** Cloudflare locationHint for each shard index. */
    private readonly syncRegions: SyncRegionHint[];
    /**
     * Whether HTTP requests entering this DO are treated as "trusted local".
     *
     * Requests reaching the DO are forwarded by the Worker, and the hostname in
     * `request.url` comes from a client-forgeable Host header, so it **must not** be used
     * to determine the origin (forging `Host: localhost` was measured to bypass the admin
     * token and read `/api/json_schemas`).
     *
     * Untrusted by default; only local dev opens this up, through a variable injected by
     * the Vite plugin (production builds never contain it).
     */
    private readonly trustLocalhost: boolean;
    /** Shard status of the latest fan-out, shown in the dashboard. */
    private syncShardStatus: Array<{
      shard: number;
      name: string;
      ok: boolean;
      latestVersion?: number;
      connections?: number;
      error?: string;
    }> = [];
    /** Promise that resolves once D1 initialization / cold-start restore finishes; fetch must await it. */
    private readonly ready: Promise<void>;
    private persistQueue: Promise<void> = Promise.resolve();
    private d1Summary: D1DeploymentSummary | null = null;

    constructor(state: DurableObjectStateLike, env: RuntimeEnv) {
      this.state = state;
      this.env = env;
      this.syncShardCount = resolveSyncShardCount(
        options.sync?.shards ?? env.VULTRO_SYNC_SHARDS,
      );
      this.syncRegions = resolveSyncRegions(
        env.VULTRO_SYNC_REGIONS,
        options.sync?.regions ?? [],
      );
      // The Vite plugin injects "true" in dev mode; production builds never contain it.
      this.trustLocalhost = env.VULTRO_TRUST_LOCALHOST === "true";

      if (!state.storage.sql) {
        throw new Error(
          'VultroDO requires a SQLite-backed Durable Object. Configure the export with storage: "sqlite".',
        );
      }

      // The DO's `transactionSync` cannot be passed as a bare function; it must be
      // called through storage.
      const storage = state.storage;
      const transactionSync = storage.transactionSync
        ? <T>(fn: () => T): T => storage.transactionSync!(fn)
        : undefined;

      const sql = createDurableObjectSqlExecutor(state.storage.sql, transactionSync);

      const rawDeploymentUrl =
        options.deploymentUrl ??
        (typeof env.VULTRO_DEPLOYMENT_URL === "string" && env.VULTRO_DEPLOYMENT_URL.trim()
          ? env.VULTRO_DEPLOYMENT_URL
          : undefined);
      // When a route prefix is configured, the URLs returned by `ctx.storage.getUrl()`
      // must carry it too, otherwise download / upload URLs bypass the Worker.
      // Applications do not need to concatenate it themselves.
      const deploymentUrl = appendPrefix(rawDeploymentUrl, options.prefix);

      // The R2 binding is optional: without it files are still stored in DO SQLite, which
      // keeps local development zero-config.
      const r2 =
        options.r2 ??
        (env.VULTRO_R2 && typeof env.VULTRO_R2 === "object"
          ? {
              bucket: env.VULTRO_R2 as R2BucketLike,
              prefix:
                typeof env.VULTRO_R2_PREFIX === "string"
                  ? env.VULTRO_R2_PREFIX
                  : undefined,
            }
          : undefined);

      const authConfig =
        options.auth ??
        ((typeof env.VULTRO_AUTH_JWKS_URI === "string" &&
          env.VULTRO_AUTH_JWKS_URI.trim() !== "") ||
        (typeof env.VULTRO_AUTH_DOMAIN === "string" &&
          env.VULTRO_AUTH_DOMAIN.trim() !== "")
          ? {
              jwksUri:
                typeof env.VULTRO_AUTH_JWKS_URI === "string" &&
                env.VULTRO_AUTH_JWKS_URI.trim() !== ""
                  ? env.VULTRO_AUTH_JWKS_URI
                  : undefined,
              domain:
                typeof env.VULTRO_AUTH_DOMAIN === "string" &&
                env.VULTRO_AUTH_DOMAIN.trim() !== ""
                  ? env.VULTRO_AUTH_DOMAIN
                  : undefined,
              issuer:
                typeof env.VULTRO_AUTH_ISSUER === "string"
                  ? env.VULTRO_AUTH_ISSUER
                  : undefined,
              audience:
                typeof env.VULTRO_AUTH_AUDIENCE === "string"
                  ? env.VULTRO_AUTH_AUDIENCE
                  : undefined,
            }
          : undefined);
      const verifyToken: TokenVerifier | undefined = authConfig
        ? createJwksVerifier(authConfig)
        : undefined;

      const d1Config =
        options.d1 ??
        (env.VULTRO_D1 && typeof env.VULTRO_D1 === "object"
          ? {
              database: env.VULTRO_D1 as D1DatabaseLike,
              key: typeof env.VULTRO_D1_KEY === "string" ? env.VULTRO_D1_KEY : undefined,
            }
          : undefined);
      const docstoreMode =
        options.docstore ??
        (typeof env.VULTRO_DOCSTORE === "string" ? env.VULTRO_DOCSTORE : undefined);
      const d1ShardCount =
        options.d1ShardCount ??
        (typeof env.VULTRO_D1_SHARD_COUNT === "string"
          ? Number(env.VULTRO_D1_SHARD_COUNT)
          : 0);
      const d1Shards =
        options.d1Shards ??
        Array.from({ length: Math.max(0, d1ShardCount) }, (_, index) => {
          const binding = env[`VULTRO_D1_${index}`];
          return binding && typeof binding === "object"
            ? (binding as D1DatabaseLike)
            : undefined;
        }).filter((database): database is D1DatabaseLike => Boolean(database));
      const shardedD1 = docstoreMode === "sharded" && d1Shards.length > 0;
      // The external SQL client must be injected by the app: drivers (pg / mysql2) are
      // installed only in apps that use an external database, so SQLite / D1 deployments
      // neither need those dependencies nor bundle them into the Worker.
      const postgresClient =
        options.postgres?.client ?? options.postgres?.createClient?.(env);
      const mysqlClient = options.mysql?.client ?? options.mysql?.createClient?.(env);
      const directD1 =
        (d1Config !== undefined || shardedD1) && (docstoreMode === "d1" || shardedD1);
      // File storage: DO SQLite (or D1) + R2. SQL / D1 / prefix are injected by the
      // Runtime through StorageContext; only the byte backend is chosen here.
      const storageFactory =
        options.storage ??
        createCloudflareStorage({
          ...(options.blobs ? { blobs: options.blobs } : {}),
          ...(r2
            ? { bucket: r2.bucket, ...(r2.prefix ? { prefix: r2.prefix } : {}) }
            : {}),
        });
      const wantsPostgres = docstoreMode === "postgres";
      const wantsMysql = docstoreMode === "mysql";
      if ((wantsPostgres && !postgresClient) || (wantsMysql && !mysqlClient)) {
        throw new Error(
          `docstore: "${docstoreMode}" requires an injected client; provide one in the ` +
            `custom Worker entry via ` +
            `createRuntime({ postgres: { createClient: (env) => new Client(...) } }) ` +
            `or mysql: { createClient }, and install pg / mysql2 in that app.`,
        );
      }
      const mysqlMode = wantsMysql && mysqlClient !== undefined;
      this.externalSqlMode = wantsPostgres || mysqlMode;
      // Only sqlite is the default CF backend; Postgres / MySQL must be passed in from
      // the config through `docStore: pgStore()` / `mysqlStore()`.
      const docStore =
        options.docStore ??
        (docstoreMode === undefined || docstoreMode === "sqlite"
          ? sqliteStore()
          : undefined);

      // Vectorize prefers the Worker binding; when local cf dev cannot run the remote
      // binding, VULTRO_VECTORIZE_* plus a Cloudflare API token can use the HTTP adapter.
      const vectorize =
        options.vectorize ??
        (env.VULTRO_VECTORIZE && typeof env.VULTRO_VECTORIZE === "object"
          ? {
              index: env.VULTRO_VECTORIZE as VectorizeIndexLike,
              namespace:
                typeof env.VULTRO_VECTORIZE_NAMESPACE === "string"
                  ? env.VULTRO_VECTORIZE_NAMESPACE
                  : undefined,
            }
          : typeof env.VULTRO_VECTORIZE_INDEX_NAME === "string" &&
              env.VULTRO_VECTORIZE_INDEX_NAME !== "" &&
              typeof (
                env.VULTRO_VECTORIZE_API_TOKEN ?? env.VULTRO_CLOUDFLARE_API_TOKEN
              ) === "string" &&
              typeof (
                env.VULTRO_VECTORIZE_ACCOUNT_ID ?? env.VULTRO_CLOUDFLARE_ACCOUNT_ID
              ) === "string"
            ? {
                index: new HttpVectorizeIndex({
                  indexName: env.VULTRO_VECTORIZE_INDEX_NAME,
                  apiToken: (env.VULTRO_VECTORIZE_API_TOKEN ??
                    env.VULTRO_CLOUDFLARE_API_TOKEN) as string,
                  accountId: (env.VULTRO_VECTORIZE_ACCOUNT_ID ??
                    env.VULTRO_CLOUDFLARE_ACCOUNT_ID) as string,
                  apiBase:
                    typeof env.VULTRO_VECTORIZE_API_BASE === "string"
                      ? env.VULTRO_VECTORIZE_API_BASE
                      : undefined,
                }),
                namespace:
                  typeof env.VULTRO_VECTORIZE_NAMESPACE === "string"
                    ? env.VULTRO_VECTORIZE_NAMESPACE
                    : undefined,
              }
            : undefined);

      // The driver must be created after the Runtime (it calls back into
      // runDueScheduledJobs), but onSchedule during construction also needs a stable
      // forwarding target, so the variable is captured by the closure first.
      let alarmScheduler: SchedulerDriver | undefined;
      this.runtime = createRuntimeGraph({
        sql,
        schema: options.schema,
        modules: options.modules,
        components: options.components,
        ...(docStore
          ? { docStore }
          : directD1
            ? {
                storeFactory: (schema) => {
                  if (shardedD1) {
                    const store = new ShardedAsyncDocumentStore(schema, d1Shards);
                    (
                      this as unknown as {
                        d1Direct?: AsyncCachedDocumentStore | ShardedAsyncDocumentStore;
                      }
                    ).d1Direct = store;
                    return store as unknown as DocumentStore;
                  }
                  const store = new AsyncCachedDocumentStore(schema, d1Config!.database);
                  (this as unknown as { d1Direct?: AsyncCachedDocumentStore }).d1Direct =
                    store;
                  return store as unknown as DocumentStore;
                },
              }
            : {}),
        onCommit: (version) => {
          this.notifySync(version);
          // Only snapshot mode needs an extra write-through; direct-D1 mode already
          // persists through store.flush().
          if (!directD1) this.scheduleD1Persist();
        },
        onSchedule: (runAt) => {
          void alarmScheduler?.schedule(runAt);
        },
        deploymentUrl,
        // Relative storage URLs need the prefix; core concatenates when deploymentUrl is undefined.
        prefix: options.prefix,
        // Storage backends such as R2 / S3 read bindings and credentials from env.
        env: env as unknown as Record<string, unknown>,
        // DO SQLite / D1 + R2 by default; custom blobs take precedence inside the factory.
        storage: storageFactory,
        verifyToken,
        backend: directD1 ? "d1" : "sqlite",
        d1: directD1 ? (shardedD1 ? d1Shards[0] : d1Config!.database) : undefined,
        vectorize,
        postgres:
          docstoreMode === "postgres" && postgresClient
            ? { client: postgresClient }
            : undefined,
        mysql:
          docstoreMode === "mysql" && mysqlClient ? { client: mysqlClient } : undefined,
        cloudAccount: {
          teamName:
            options.cloudAccount?.teamName ??
            (typeof env.VULTRO_CLOUD_TEAM_NAME === "string"
              ? env.VULTRO_CLOUD_TEAM_NAME
              : undefined),
          projectName:
            options.cloudAccount?.projectName ??
            (typeof env.VULTRO_CLOUD_PROJECT_NAME === "string"
              ? env.VULTRO_CLOUD_PROJECT_NAME
              : undefined),
          billingUrl:
            options.cloudAccount?.billingUrl ??
            (typeof env.VULTRO_CLOUD_BILLING_URL === "string"
              ? env.VULTRO_CLOUD_BILLING_URL
              : undefined),
          apiToken:
            options.cloudAccount?.apiToken ??
            (typeof env.VULTRO_CLOUD_BILLING_TOKEN === "string"
              ? env.VULTRO_CLOUD_BILLING_TOKEN
              : undefined),
        },
        cloudflare: {
          apiToken:
            options.cloudflare?.apiToken ??
            (typeof env.VULTRO_CLOUDFLARE_API_TOKEN === "string"
              ? env.VULTRO_CLOUDFLARE_API_TOKEN
              : undefined),
          accountId:
            options.cloudflare?.accountId ??
            (typeof env.VULTRO_CLOUDFLARE_ACCOUNT_ID === "string"
              ? env.VULTRO_CLOUDFLARE_ACCOUNT_ID
              : undefined),
          zoneId:
            options.cloudflare?.zoneId ??
            (typeof env.VULTRO_CLOUDFLARE_ZONE_ID === "string"
              ? env.VULTRO_CLOUDFLARE_ZONE_ID
              : undefined),
          workerName:
            options.cloudflare?.workerName ??
            (typeof env.VULTRO_CLOUDFLARE_WORKER_NAME === "string"
              ? env.VULTRO_CLOUDFLARE_WORKER_NAME
              : typeof env.VULTRO_DEPLOYMENT_URL === "string"
                ? new URL(env.VULTRO_DEPLOYMENT_URL).hostname.split(".")[0]
                : undefined),
          databaseId:
            options.cloudflare?.databaseId ??
            (typeof env.VULTRO_CLOUDFLARE_D1_DATABASE_ID === "string"
              ? env.VULTRO_CLOUDFLARE_D1_DATABASE_ID
              : undefined),
          aiGatewayId:
            options.cloudflare?.aiGatewayId ??
            (typeof env.VULTRO_CLOUDFLARE_AI_GATEWAY_ID === "string"
              ? env.VULTRO_CLOUDFLARE_AI_GATEWAY_ID
              : undefined),
          apiBase:
            options.cloudflare?.apiBase ??
            (typeof env.VULTRO_CLOUDFLARE_API_BASE === "string"
              ? env.VULTRO_CLOUDFLARE_API_BASE
              : undefined),
        },
      });

      alarmScheduler = createAlarmSchedulerDriver(
        {
          nextRun: () => this.runtime.nextScheduledRun(),
          runDue: () => this.runtime.runDueScheduledJobs(),
        },
        this.state.storage,
        { waitUntil: (promise) => this.state.waitUntil?.(promise) },
      );
      this.scheduler = alarmScheduler;

      if (directD1 || this.externalSqlMode || mysqlMode) {
        this.d1Mode = "document";
        const hydrate = () => this.hydrateFromD1();
        this.ready = this.state.blockConcurrencyWhile
          ? this.state.blockConcurrencyWhile(hydrate)
          : hydrate();
      } else if (d1Config) {
        this.d1Mode = "snapshot";
        this.d1 = new D1DeploymentStore(d1Config.database, d1Config.key ?? "global");
        const hydrate = () => this.hydrateFromD1();
        this.ready = this.state.blockConcurrencyWhile
          ? this.state.blockConcurrencyWhile(hydrate)
          : hydrate();
      } else {
        this.d1Mode = "none";
        // SQLite mode must restore the same in-memory caches (usage limits / project
        // settings / execution logs); loading them under SQLite is a synchronous read, so
        // putting it in ready adds no network wait.
        const hydrateSqlite = async () => {
          try {
            await this.runtime.loadBackends();
          } catch (error) {
            console.error("[vultro] SQLite backend load failed:", error);
          }
        };
        this.ready = this.state.blockConcurrencyWhile
          ? this.state.blockConcurrencyWhile(hydrateSqlite)
          : hydrateSqlite();
      }

      // A DO may be woken up / restarted while jobs are pending: once data recovery is
      // done, restore the alarm from `_vultro_crons` / `_vultro_scheduled_jobs`.
      // Direct-D1 mode must wait for loadBackends in `ready`, otherwise pending jobs that
      // already exist in D1 but are not in memory yet would be missed.
      void this.ready
        .then(() => {
          this.scheduler.start();
        })
        .catch((error) => {
          console.error("[vultro] failed to restore scheduler alarm:", error);
        });

      // Admin token for the system UDFs (`_system/frontend/*`).
      // Once `VULTRO_ADMIN_TOKEN` is set, only requests carrying
      // `Authorization: Convex <token>` may call them.
      //
      // When it is not set, localhost is **no longer** trusted implicitly: the request
      // hostname comes from a forgeable Host header. Local dev has the Vite plugin inject
      // that variable (see `local` in `fetch()`).
      const adminToken =
        typeof env.VULTRO_ADMIN_TOKEN === "string" && env.VULTRO_ADMIN_TOKEN
          ? env.VULTRO_ADMIN_TOKEN
          : undefined;
      this.http = createHttpApi(this.runtime, { adminToken });
    }

    /**
     * All HTTP requests are handled by the HTTP API.
     *
     * This carries both the public routes and the `/internal/*` routes:
     * - public routes are forwarded by the Worker;
     * - internal routes are only called by VultroSyncDO through the Service Binding / DO stub.
     */
    async fetch(request: Request): Promise<Response> {
      await this.ready;
      // `local` may only come from the deployment config, never from the request Host header.
      const response = await this.http(request, { local: this.trustLocalhost });
      // query does not trigger flushBackends; execution logs are written to SQLite / D1
      // before the response is returned so Project Usage and usage limits do not reset to
      // zero after a DO restart.
      await this.runtime.flushExecutionLogs();
      return response;
    }

    /**
     * DO alarm: runs scheduled jobs that are due and sets the next alarm.
     *
     * Cloudflare keeps scheduling according to setAlarm once alarm() resolves; setAlarm
     * must therefore be awaited explicitly, otherwise the object may go idle before the
     * next run is written back.
     */
    async alarm(): Promise<void> {
      await this.ready;
      // fire() runs runDueScheduledJobs internally; when it finishes, the Runtime calls
      // back into schedule() through onSchedule to set the next alarm.
      await this.scheduler.fire();
      await this.runtime.flushExecutionLogs();
    }

    /**
     * D1 cold-start restore: only overwrite when the local DO SQLite has no documents at
     * all, so an old snapshot cannot roll back transactions that are already newer locally.
     */
    private async hydrateFromD1(): Promise<void> {
      if (this.d1Direct || this.externalSqlMode) {
        try {
          await this.runtime.loadBackends();
        } catch (error) {
          console.error("[vultro] D1 backend load failed:", error);
        }
        return;
      }
      if (!this.d1) return;
      try {
        await this.d1.initialize();
        this.d1Summary = await this.d1.summary();
        if (this.runtime.documentCount() > 0) return;
        const snapshot = await this.d1.load();
        if (!snapshot) return;
        await this.runtime.snapshots.restore(snapshot);
      } catch (error) {
        // A briefly unavailable D1 must not block DO startup; local SQLite can still serve requests.
        console.error("[vultro] D1 hydrate failed:", error);
      }
    }

    /** Write-throughs the latest snapshot to D1 after every commit, serially so an old snapshot cannot overwrite a newer one. */
    private scheduleD1Persist(): void {
      if (!this.d1) return;
      const task = this.persistQueue.then(async () => {
        const snapshot = await this.runtime.snapshots.export("d1");
        this.d1Summary = await this.d1!.save(snapshot);
      });
      this.persistQueue = task.catch(() => undefined);
      this.state.waitUntil?.(task);
    }

    /** Called by the dashboard / ops scripts: persists to D1 immediately. */
    async persistD1Now(): Promise<unknown> {
      await this.ready;
      if (this.d1Direct) {
        await this.d1Direct.flush();
        return {
          mode: "document-store",
          commitTs: this.runtime.version,
        };
      }
      if (!this.d1) return null;
      const snapshot = await this.runtime.snapshots.export("d1-manual");
      this.d1Summary = await this.d1.save(snapshot);
      return this.d1Summary;
    }

    /** Restores the current deployment from D1 (destructive; only exposed in dashboard write mode). */
    async restoreD1Now(): Promise<{
      restored: boolean;
      summary: D1DeploymentSummary | null;
      documents?: number;
      mode?: string;
    }> {
      await this.ready;
      if (this.d1Direct) {
        await this.d1Direct.load();
        return { restored: true, summary: null, mode: "document-store" };
      }
      if (!this.d1) return { restored: false, summary: null };
      const snapshot = await this.d1.load();
      if (!snapshot) return { restored: false, summary: this.d1Summary };
      const result = await this.runtime.snapshots.restore(snapshot);
      return { restored: true, summary: this.d1Summary, documents: result.documents };
    }

    /** Dashboard backend status: SQLite is always available, byte backend / D1 depend on config. */
    async backendStatus(): Promise<Record<string, unknown>> {
      await this.ready;
      this.d1Summary = this.d1 ? await this.d1.summary() : null;
      // `blobstore` is the concrete type (`r2` / `s3` / `local` / false); the `r2` field is
      // kept for existing dashboard code and now means "an external byte backend exists".
      const blobstore = this.runtime.storage.blobstore;
      return {
        sql: { kind: "durable-object-sqlite", configured: true },
        blobstore,
        r2: { configured: blobstore !== false, kind: blobstore },
        d1: {
          configured: this.d1Mode !== "none",
          mode: this.d1Mode,
          summary: this.d1Summary,
        },
      };
    }

    /**
     * Notifies the sync layer after a commit.
     *
     * `waitUntil` lets the notification continue after the response is returned, so
     * mutation latency is not affected by WebSocket broadcasting, and SyncDO and VultroDO
     * do not end up in a circular wait.
     */
    private notifySync(version: number): void {
      const namespace = this.env.VULTRO_SYNC_DO as DurableObjectNamespaceLike | undefined;
      if (!namespace) return;
      const promise = (async () => {
        const map = await resolveSyncShardMapFromEnv(this.env as Record<string, unknown>);
        const targets =
          map?.shards ??
          syncShardNames(this.syncShardCount).map((name, shard) => ({
            shard,
            name,
            region: syncShardRegion(this.syncRegions, shard),
          }));
        const items = await Promise.all(
          targets.map(async ({ shard, name, region }) => {
            try {
              const stub = namespace.get(namespace.idFromName(name), {
                ...(region ? { locationHint: region } : {}),
              });
              const response = await stub.fetch(
                new Request("https://sync.internal/notify", {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    ...(region ? { "x-vultro-sync-region": region } : {}),
                  },
                  body: JSON.stringify({ version, shard, region }),
                }),
              );
              const body = (await response.json().catch(() => ({}))) as {
                latestVersion?: number;
                connections?: number;
              };
              return {
                shard,
                name,
                region: region ?? null,
                ok: response.ok,
                latestVersion: Number(body.latestVersion ?? version),
                connections: Number(body.connections ?? 0),
              };
            } catch (error) {
              return {
                shard,
                name,
                region: region ?? null,
                ok: false,
                latestVersion: version,
                connections: 0,
                error: error instanceof Error ? error.message : String(error),
              };
            }
          }),
        );
        this.syncShardStatus = items;
        await this.reportSyncToCoordinator(items);
      })();
      this.state.waitUntil?.(promise);
    }

    /**
     * Reports the connection count of each shard to the global-auto Coordinator.
     *
     * The Coordinator writes the KV shard map; the next sync request handled by the Worker
     * will use the new map.
     */
    private async reportSyncToCoordinator(
      items: Array<{
        shard: number;
        name: string;
        region?: string | null;
        connections: number;
        ok: boolean;
      }>,
    ): Promise<void> {
      const namespace = this.env.VULTRO_SYNC_COORDINATOR as
        DurableObjectNamespaceLike | undefined;
      if (!namespace) return;
      await Promise.all(
        items.map(async (item) => {
          try {
            const stub = namespace.get(namespace.idFromName("global"));
            await stub.fetch(
              new Request("https://sync-coordinator.internal/report", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  shard: item.shard,
                  name: item.name,
                  region: item.region ?? undefined,
                  connections: item.connections,
                }),
              }),
            );
          } catch (error) {
            console.error("Failed to report sync shard:", error);
          }
        }),
      );
    }

    /** Dashboard: queries /health of each shard to confirm the version has propagated. */
    async syncShardsStatus(): Promise<Record<string, unknown>> {
      const namespace = this.env.VULTRO_SYNC_DO as DurableObjectNamespaceLike | undefined;
      const map = await resolveSyncShardMapFromEnv(this.env as Record<string, unknown>);
      const targets =
        map?.shards ??
        syncShardNames(this.syncShardCount).map((name, shard) => ({
          shard,
          name,
          region: syncShardRegion(this.syncRegions, shard),
        }));
      if (!namespace) {
        return {
          shards: targets.length,
          configured: false,
          items: [],
        };
      }
      const items = await Promise.all(
        targets.map(async ({ shard, name, region }) => {
          try {
            const stub = namespace.get(namespace.idFromName(name), {
              ...(region ? { locationHint: region } : {}),
            });
            const response = await stub.fetch(
              new Request("https://sync.internal/health", {
                headers: {
                  "x-vultro-sync-shard": String(shard),
                  ...(region ? { "x-vultro-sync-region": region } : {}),
                },
              }),
            );
            const body = (await response.json()) as {
              latestVersion?: number;
              connections?: number;
              shard?: number;
              region?: string;
            };
            return {
              shard,
              name,
              ok: response.ok,
              latestVersion: Number(body.latestVersion ?? 0),
              connections: Number(body.connections ?? 0),
              region: body.region ?? null,
            };
          } catch (error) {
            return {
              shard,
              name,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            };
          }
        }),
      );
      return {
        shards: targets.length,
        configured: true,
        items,
      };
    }
  }

  /**
   * Sync Durable Object.
   *
   * Keeps the subscription set of every WebSocket connection and re-runs queries after
   * data changes. Connection state lives in memory: with the standard WebSocket API the
   * DO stays alive while connections exist; if Hibernation is needed later, connection
   * state has to be persisted to storage.
   */
  /**
   * Sync Durable Object.
   *
   * Only the Cloudflare-specific parts live here: the WebSocket handshake
   * (`WebSocketPair`), DO alarm scheduling, and calling the transactor through the DO
   * binding. The subscription / broadcast / auth protocol logic all lives in
   * `SyncEngine`, shared with the Bun runtime.
   */
  class VultroSyncDO {
    private readonly state: DurableObjectStateLike;
    private readonly env: RuntimeEnv;
    private readonly engine: SyncEngine;
    /** Connection id -> engine connection object, used to locate it on message / close. */
    private readonly connections = new Map<string, SyncConnection>();
    private readonly adminToken?: string;
    /**
     * Whether every connection of this DO is treated as "trusted local".
     *
     * Local development only: inside the DO a public origin cannot be distinguished (the
     * request hostname is forgeable), so production must rely on `VULTRO_ADMIN_TOKEN`.
     * Trusting requires explicitly setting `VULTRO_TRUST_LOCALHOST=true` (the Vite plugin
     * injects it in dev) instead of assuming "localhost is safe anyway".
     */
    private readonly trustLocalhost: boolean;

    constructor(state: DurableObjectStateLike, env: RuntimeEnv) {
      this.state = state;
      this.env = env;
      this.adminToken =
        typeof env.VULTRO_ADMIN_TOKEN === "string" && env.VULTRO_ADMIN_TOKEN
          ? env.VULTRO_ADMIN_TOKEN
          : undefined;
      // The Vite plugin injects "true" in dev mode; production builds never contain it.
      this.trustLocalhost = env.VULTRO_TRUST_LOCALHOST === "true";

      const namespace = env.VULTRO_DO as DurableObjectNamespaceLike | undefined;
      this.engine = new SyncEngine({
        // The transactor is the VultroDO DO stub; the request format matches `/internal/*`.
        transactor: {
          fetch: async (request: Request) => {
            if (!namespace) {
              throw new Error("VULTRO_DO binding is missing; cannot execute functions");
            }
            const stub = namespace.get(namespace.idFromName(TRANSACTOR_INSTANCE_NAME));
            return stub.fetch(request);
          },
        },
        adminToken: this.adminToken,
        // A DO alarm is a one-shot schedule; the engine sets it again whenever a Ping is needed.
        schedulePing: (runAt) => {
          const setAlarm = this.state.storage.setAlarm;
          if (!setAlarm) return;
          void setAlarm.call(this.state.storage, runAt).catch(() => {
            // Some test environments do not support alarms; ignoring this is fine.
          });
        },
      });
    }

    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);

      if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        return this.acceptWebSocket(request);
      }

      if (url.pathname === "/notify") {
        const body = (await request.json()) as { version?: number };
        const version = Number(body.version ?? 0);
        await this.engine.notify(version);
        return Response.json({
          ok: true,
          connections: this.engine.connectionCount,
          latestVersion: this.engine.version,
        });
      }

      if (url.pathname === "/health") {
        const shardHeader = request.headers.get("x-vultro-sync-shard");
        return Response.json({
          ok: true,
          shard: shardHeader === null ? null : Number(shardHeader),
          region:
            request.headers.get("x-vultro-sync-region") ??
            (typeof this.env.VULTRO_REGION === "string" ? this.env.VULTRO_REGION : null),
          connections: this.engine.connectionCount,
          latestVersion: this.engine.version,
        });
      }

      return new Response("Not found", { status: 404 });
    }

    /** DO alarm: periodically Pings clients so connections are not dropped after 60s of silence. */
    async alarm(): Promise<void> {
      this.engine.ping();
    }

    private acceptWebSocket(request: Request): Response {
      const pair = new (globalThis as any).WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      server.accept();

      const connection = this.engine.attach(server, {
        // Requests reaching the DO are forwarded by the Worker, and the hostname in
        // `request.url` comes from a client-forgeable Host header, so it **must not** be
        // used to decide "is this local".
        //
        // Hence untrusted by default (VULTRO_ADMIN_TOKEN is required). Local development
        // without a token can explicitly set VULTRO_TRUST_LOCALHOST=true — that is an
        // explicit deployment decision rather than guessing from request contents.
        local: this.trustLocalhost,
      });
      this.connections.set(connection.id, connection);

      server.addEventListener("message", (event: MessageEvent) => {
        void this.engine.receive(connection, dataToString(event.data));
      });
      server.addEventListener("close", () => {
        this.connections.delete(connection.id);
        this.engine.detach(connection);
      });
      server.addEventListener("error", () => {
        this.connections.delete(connection.id);
        this.engine.detach(connection);
      });

      return new Response(null, { status: 101, webSocket: client } as ResponseInit);
    }
  }

  return {
    VultroDO,
    VultroSyncDO,
    /** Default Worker export, see worker.ts. */
    worker: createRuntimeWorker(
      resolveSyncShardCount(options.sync?.shards, 1),
      options.sync?.regions ?? [],
      {
        countryMap: options.sync?.countryMap,
        regionMap: options.sync?.regionMap,
        defaultRegion: options.sync?.defaultRegion,
        useColoAsRegion: options.sync?.useColoAsRegion,
      },
      options.prefix,
    ),
  };
}

/**
 * Appends the route prefix to deploymentUrl (idempotent).
 *
 * Returns it unchanged when the prefix is already present so repeated configuration does
 * not produce `/v/v`.
 */
function appendPrefix(
  deploymentUrl: string | undefined,
  prefix: string | undefined,
): string | undefined {
  if (!deploymentUrl || !prefix) return deploymentUrl;
  const normalized = `/${prefix.trim().replace(/^\/+|\/+$/g, "")}`;
  if (normalized === "/") return deploymentUrl;
  const base = deploymentUrl.replace(/\/+$/, "");
  if (base.endsWith(normalized)) return base;
  return `${base}${normalized}`;
}

/** WebSocket event data may be a string / ArrayBuffer / TypedArray. */
function dataToString(data: unknown): string {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
  }
  return String(data);
}
