import {
  type DocumentStore,
  FilterBuilder,
  QueryBuilder,
  Transaction,
  evaluateExpression,
  type Doc,
  type Expression,
  type PendingWrite,
  type TransactionSharedState,
} from "./database.ts";
import { decodeDocumentId } from "./id-codec.ts";
import {
  deliverIntegrationBatch,
  type IntegrationFetch,
  type IntegrationLogEvent,
} from "./integration-delivery.ts";
import {
  getVectorIndex,
  readSchema,
  type SchemaInfo,
  type TableInfo,
  type VectorIndexInfo,
} from "./schema.ts";
import {
  buildVectorFilter,
  compareVectorResults,
  cosineSimilarity,
  documentVector,
  normalizeQueryVector,
  vectorBytes,
  type VectorizeIndexLike,
} from "./vector.ts";
import {
  FunctionRegistry,
  getFunctionName,
  resolveFunctionReference,
  type RegisteredFunction,
} from "./registry.ts";
import type { SqlExecutor } from "./sql.ts";
import { identityFromPayload, type TokenVerifier, type UserIdentity } from "./auth.ts";
import {
  DeploymentJwtSigner,
  readDeploymentPrivateKey,
  type JwksDocument,
} from "./jwt.ts";
import { CronService, type CronJob, type CronSpec, type CronStore } from "./crons.ts";
import { SchedulerService, type ScheduledJob } from "./scheduler.ts";
import type { D1DatabaseLike } from "./d1.ts";
import {
  D1AsyncQueryBuilder,
  D1AsyncTransaction,
  type D1AsyncStoreLike,
} from "./d1-query.ts";
import {
  D1CronService,
  D1SchedulerService,
  D1SnapshotPersistence,
} from "./d1-services.ts";
import { ExecutionLogStore } from "./execution-logs.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { UsageLimitService } from "./usage-limits.ts";
import type { PostgresClientLike, MysqlClientLike } from "./docstore.ts";
import type { DocStoreBackend, DocStoreRuntime } from "./docstore.ts";

/**
 * Official Convex components (workflow / workpool and friends) request function
 * handles through `createFunctionHandle()` from `convex/server`. The Convex
 * backend implements it as a syscall; Vultro defines a "handle" as a directly
 * resolvable function path string:
 *
 * - app functions: `"workflows:myWorkflow"`
 * - functions inside a component:
 *   `"_reference/childComponent/<mount>/<module>/<export>"`, which the runtime
 *   can already resolve as a component reference.
 *
 * A minimal syscall shim is installed here so official components do not throw
 * "Convex is not defined" on Vultro. Only function handles are covered; other
 * syscalls still throw, so behavior never diverges silently.
 */
const globalConvex = globalThis as unknown as {
  Convex?: {
    asyncSyscall?: (op: string, arg: string) => Promise<string>;
    syscall?: (op: string, arg: string) => string;
  };
};
/**
 * Runtime namespace of the current execution context; used to encode function
 * handles into absolute paths.
 *
 * `AsyncLocalStorage` is used instead of a global stack: actions of two
 * components may run concurrently, and a global stack would let A observe B's
 * namespace after an await resumes. ALS binds the state to the current async
 * call chain, so nested and concurrent calls are isolated correctly.
 */
const handleNamespaceStorage = new AsyncLocalStorage<string>();

function currentHandleNamespace(): string {
  return handleNamespaceStorage.getStore() ?? "";
}

/** Records the namespace for the duration of a handler so createFunctionHandle can use it. */
async function withHandleNamespace<T>(
  namespace: string,
  fn: () => T | Promise<T>,
): Promise<T> {
  return handleNamespaceStorage.run(namespace, async () => await fn());
}

/** Encodes a Convex function address into a Vultro handle. */
function encodeFunctionHandle(address: {
  name?: string;
  reference?: string;
  functionHandle?: string;
}): string {
  const namespace = currentHandleNamespace();
  if (address.name) {
    // Already a Vultro handle (workpool passes handles to createFunctionHandle
    // again): reuse it as-is to avoid double encoding such as vultro://a/vultro://b.
    if (address.name.startsWith("vultro://")) return address.name;
    return `vultro://${namespace}/${address.name}`;
  }
  if (address.reference?.startsWith("vultro://")) return address.reference;
  if (address.reference?.startsWith("_reference/childComponent/")) {
    const parts = address.reference
      .slice("_reference/childComponent/".length)
      .split("/")
      .filter(Boolean);
    const mount = parts.shift();
    const exportName = parts.pop();
    if (mount && exportName) {
      const modulePath = parts.join("/");
      const target = [namespace, mount].filter(Boolean).join(".");
      return `vultro://${target}/${modulePath ? `${modulePath}:${exportName}` : exportName}`;
    }
  }
  if (address.functionHandle) return address.functionHandle;
  throw new Error("createFunctionHandle received an invalid function reference");
}

globalConvex.Convex ??= {};
globalConvex.Convex.asyncSyscall ??= async (op, arg) => {
  if (op === "1.0/createFunctionHandle") {
    return JSON.stringify(encodeFunctionHandle(JSON.parse(arg)));
  }
  throw new Error(`Unsupported Convex async syscall: ${op}`);
};
globalConvex.Convex.syscall ??= (op) => {
  throw new Error(`Unsupported Convex syscall: ${op}`);
};
import {
  ProjectService,
  type CloudAccountConfig,
  type CloudflareDomainConfig,
} from "./project.ts";
import {
  D1StoragePersistence,
  StorageService,
  type BlobStore,
  type Storage,
  type StorageFactory,
} from "./storage/index.ts";
import { SnapshotService } from "./snapshots.ts";
import { createSystemModules } from "./system.ts";
import { captureConsole, formatClientLogLine, type CapturedLogLine } from "./logging.ts";
import {
  convexToJson,
  isValidator,
  jsonToConvex,
  normalizeResult,
  validateDocument,
  validateValue,
  type AnyValidator,
} from "./values.ts";

/**
 * ============================================================================
 * Runtime: function execution, transaction boundaries, context injection
 * ============================================================================
 *
 * This file combines the "storage layer" and the "function registry" into an
 * executable Convex backend:
 *
 * - `runQuery`    : read-only, serialized, guaranteeing a consistent snapshot;
 * - `runMutation` : runs inside a transaction, then commits atomically and
 *                   returns the new version;
 * - `runAction`   : may perform arbitrary side effects and reaches query/mutation
 *                   indirectly through ctx.
 *
 * All database access is serialized through a single async mutex. A Durable
 * Object is single-threaded, but user functions may `await`; without the lock the
 * overlays of two mutations would interleave and break transaction semantics.
 * Serialization buys simple, reliable correctness at the scale of a single DO.
 */

/** A simple async mutex: only one database task runs at a time. */
class Mutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T> | T): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

/** Function kinds used by the Health page concurrency metrics. */
type ConcurrencyKind = "query" | "mutation" | "action";

interface ConcurrencyState {
  running: number;
  queued: number;
}

interface ConcurrencySample {
  ts: number;
  running: number;
  queued: number;
}

export type ConcurrencyTimeseriesPoint = [
  { secs_since_epoch: number; nanos_since_epoch: number },
  number | null,
];

export interface RemoteStorageLike {
  get(storageId: string): Promise<Uint8Array | null>;
  getUrl(storageId: string): Promise<string | null>;
  getMetadata(storageId: string): Promise<{ size: number; contentType?: string } | null>;
  generateUploadUrl(): Promise<string>;
  delete(storageId: string): Promise<void>;
  store(bytes: Uint8Array, options?: { contentType?: string }): Promise<string>;
}

export interface RemoteSchedulerLike {
  runAt(
    runAt: number,
    path: string,
    args: Record<string, unknown>,
    kind: "mutation" | "action",
    /** Job id already generated by the caller; keeps references stable across commit. */
    id?: string,
  ): Promise<string>;
  cancel(id: string): Promise<void>;
}

export interface RuntimeOptions {
  /** SQL executor (Durable Object SQLite or bun:sqlite in tests). */
  sql: SqlExecutor;
  /** The return value of `defineSchema()`; a normalized SchemaInfo also works. */
  schema?: unknown;
  /** Module map: `{ messages: import * as messages }`. */
  modules: Record<string, unknown>;
  /** Callback after every successful commit, used to notify the sync layer. */
  onCommit?: (version: number) => void;
  /**
   * Execution time of the next scheduled job (Unix ms).
   *
   * Platform adapters wire it to a DO alarm / setTimeout through `SchedulerDriver`;
   * tests may ignore it and call `runDueScheduledJobs()` directly.
   */
  onSchedule?: (runAt: number) => void;
  /**
   * Public deployment URL, used by `ctx.storage.getUrl()` /
   * `generateUploadUrl()` to return absolute URLs. Relative paths are returned
   * when it is not configured.
   */
  deploymentUrl?: string;
  /**
   * fetch used for integration delivery; injectable in tests and defaults to
   * globalThis.fetch in production.
   */
  integrationFetch?: IntegrationFetch;
  /**
   * Worker route prefix (for example `"/v1"`). When `deploymentUrl` is not
   * configured, storage URLs carry it so `fetch("/_storage/upload")` does not
   * fall into a static asset 404.
   */
  prefix?: string;
  /** Storage / scheduler namespace; a component Runtime uses the component name. */
  namespace?: string;
  /** Top-level app Runtime; component Runtimes resolve absolute handles through it. */
  root?: Runtime;
  /**
   * File storage factory (`@vultro/core/storage`).
   *
   * Every runtime package supplies a default implementation: DO SQLite + R2 on
   * Cloudflare, native SQLite + local folder on Bun / Node. The Runtime calls it
   * per namespace, so components get an isolated metadata view.
   *
   * When unset it falls back to the `blobs` / `r2` convenience fields below (for
   * tests and embedded use).
   */
  storage?: StorageFactory;
  /**
   * Worker env / process environment; passed to the storage backend to resolve
   * R2 / S3 bindings and credentials.
   *
   * Only pass bindings that are safe to expose to business code; never put admin
   * tokens and other credentials here (storage only needs object storage config).
   */
  env?: Record<string, unknown>;
  /**
   * File byte backend (R2 / S3 / local disk).
   *
   * Only used when `storage` is not provided. Without it, bytes live only in a
   * base64 copy inside DO SQLite. With it, metadata stays in SQLite / D1 while
   * bytes are written here as well and read from here first.
   */
  blobs?: BlobStore;
  /**
   * Document store backend package selector (`pgStore()` / `d1Store()` and so on).
   *
   * When provided, the backend's `create()` builds the DocumentStore; otherwise
   * the existing rules over `store` / `storeFactory` / SQL / D1 apply.
   */
  docStore?: DocStoreBackend;
  /** Current runtime; passed to the backend package's `create(runtime, context)` to pick an environment. */
  runtime?: DocStoreRuntime;
  /**
   * An already initialized DocumentStore.
   *
   * Component runtimes use it to share the parent Runtime's SQLite / transaction
   * lock; ordinary runtimes do not pass it.
   */
  store?: DocumentStore;
  /**
   * Custom DocumentStore factory.
   *
   * D1 direct mode uses it to hand the schema to `AsyncCachedDocumentStore`;
   * ordinary mode omits it and the Runtime creates the default DO SQLite
   * DocumentStore.
   */
  storeFactory?: (schema: SchemaInfo) => DocumentStore;
  /**
   * Internal service backend. With `d1`, scheduler / cron / storage / snapshot use
   * D1 too instead of DO SQLite; the document store is still chosen by
   * `storeFactory`.
   */
  backend?: "sqlite" | "d1";
  /** Database binding used by D1 direct mode. */
  d1?: D1DatabaseLike;
  /** Postgres document store client; injected by the config / custom entry. */
  postgres?: {
    client: PostgresClientLike;
  };
  /** MySQL / TiDB document store client; injected by the config / custom entry. */
  mysql?: {
    client: MysqlClientLike;
  };
  /** Proxies storage / scheduler through DATA_SERVICE when running isolated. */
  remote?: {
    storage?: RemoteStorageLike;
    scheduler?: RemoteSchedulerLike;
  };
  /** External Cloudflare Vectorize index; when configured, ctx.vectorSearch prefers it. */
  vectorize?: {
    index: VectorizeIndexLike;
    /** Vectorize namespace; defaults to "vultro". */
    namespace?: string;
  };
  /** Cloudflare config needed for custom domain validation / Workers Custom Domains. */
  cloudflare?: CloudflareDomainConfig;
  /** Cloud team / billing endpoint config. */
  cloudAccount?: CloudAccountConfig;
  /** Shared mutex; a component runtime must reuse the parent Runtime's lock. */
  lock?: { run<T>(fn: () => Promise<T> | T): Promise<T> };
  /**
   * JWT verifier (for example `createJwksVerifier`).
   *
   * Without it, tokens issued by this deployment's `ctx.auth.signJwt()` can still
   * be verified; the verifier configured here is for external identity providers
   * (Clerk / Auth0 / OIDC and friends).
   */
  verifyToken?: TokenVerifier;
  /**
   * Public deployment URL (including the API prefix), for example
   * `https://example.com/v1`.
   *
   * `ctx.auth.signJwt()` uses it for `iss`, and `/.well-known/jwks.json` is
   * mounted under the same address. When omitted it tries `CONVEX_CLOUD_URL`,
   * then `VULTRO_DEPLOYMENT_URL`, and finally `http://localhost` + prefix.
   */
  cloudUrl?: string;
  /** Local deployment JWT signer config. */
  jwt?: {
    /** Fixed private key JWK; used to share the signing key across instances. */
    privateKey?: JsonWebKey;
  };
}

export interface RunResult<T = unknown> {
  result: T;
  version: number;
  logLines: string[];
}

export interface QueryResult<T = unknown> {
  result: T;
  logLines: string[];
}

/**
 * Execution log used by the dashboard.
 *
 * It records the metadata of each function execution (path, kind, duration,
 * success/failure, version) and does not intercept `console.log`; user console
 * output still goes to the Worker log.
 */
/** Extra options for a single execution (test identity and so on). */
export interface RunOptions {
  /** Identity injected by tests / custom callers; `ctx.auth.getUserIdentity()` returns it. */
  identity?: unknown;
  /**
   * Whether `_system/*` system UDFs may be called.
   *
   * Only dashboard admin requests / local WebSocket connections set it; ordinary
   * clients still cannot reach system functions.
   */
  allowSystem?: boolean;
  /** Target component path (resolved from a component function reference). */
  componentPath?: string;
  /** Whether `componentPath` is rooted at the deployment (used by function handles). */
  rootScoped?: boolean;
}

export interface ExecutionUsageStats {
  memoryUsedMb: number | null;
  databaseReadBytes: number;
  databaseWriteBytes: number;
  databaseIoReadBytes: number;
  databaseIoWriteBytes: number;
  databaseReadDocuments: number;
  /** Vultro also records written documents; the official shape lacks it and the dashboard ignores it. */
  databaseWriteDocuments: number;
  storageReadBytes: number;
  storageWriteBytes: number;
  vectorIndexReadBytes: number;
  vectorIndexWriteBytes: number;
  textIndexQueryBytes: number;
  textIndexWriteQueryBytes: number;
  vectorIndexReadQueryBytes: number;
  vectorIndexWriteQueryBytes: number;
  networkEgressBytes: number;
}

export interface ExecutionLog {
  id: number;
  at: number;
  path: string;
  kind: "query" | "mutation" | "action" | "dashboard";
  status: "success" | "error";
  durationMs: number;
  version?: number;
  error?: string;
  /** Structured logs produced by `console.*` inside the function. */
  logLines: CapturedLogLine[];
  /** Estimated resource usage of this call. */
  usageStats: ExecutionUsageStats;
  /** Approximate size of arguments / return value, shown in the dashboard drilldown. */
  args?: string[];
  returnBytes?: number;
  caller: string;
  identityType: string;
}

/** All-zero usage stats, used by actions / system calls without a transaction. */
function emptyUsageStats(): ExecutionUsageStats {
  return {
    memoryUsedMb: null,
    databaseReadBytes: 0,
    databaseWriteBytes: 0,
    databaseIoReadBytes: 0,
    databaseIoWriteBytes: 0,
    databaseReadDocuments: 0,
    databaseWriteDocuments: 0,
    storageReadBytes: 0,
    storageWriteBytes: 0,
    vectorIndexReadBytes: 0,
    vectorIndexWriteBytes: 0,
    textIndexQueryBytes: 0,
    textIndexWriteQueryBytes: 0,
    vectorIndexReadQueryBytes: 0,
    vectorIndexWriteQueryBytes: 0,
    networkEgressBytes: 0,
  };
}

/** Input of a batched query; one sync broadcast reuses the same read-only transaction. */
export interface BatchQuery {
  path: string;
  args: Record<string, unknown>;
  /** Only public functions are allowed (WebSocket subscriptions must enable it). */
  publicOnly?: boolean;
}

/** A single result of a batched query. */
export interface BatchQueryResult {
  path: string;
  ok: boolean;
  result?: unknown;
  error?: unknown;
}

/**
 * Runtime core.
 *
 * One Durable Object instance holds one Runtime; tests can also create one directly.
 */
/**
 * Side effects collected while a mutation runs.
 *
 * schedule / cancel are only written to SQLite after the transaction commits, so
 * "a failed mutation never leaves ghost scheduled jobs".
 */
interface MutationEffects {
  /** Job + the runtime that created it; jobs scheduled inside a component go back to the component scheduler. */
  schedules: Array<{ job: ScheduledJob; runtime: Runtime }>;
  cancels: Array<{ id: string; runtime: Runtime }>;
  /**
   * File bytes waiting to be deleted.
   *
   * The delete **must** be deferred until after the transaction commits:
   * `ctx.storage` bytes live outside the transaction, so if the mutation throws
   * halfway and rolls back, the documents return but the bytes are already gone —
   * the record becomes bad data with metadata but unreadable content (reproduced
   * in practice).
   *
   * The cost of the opposite order is orphaned bytes when a committed delete
   * fails. That is the safer trade-off: orphans only waste space and never break
   * visible data.
   */
  storageDeletes: Array<{ id: string; runtime: Runtime }>;
  /** Component runtimes participating in this transaction whose Vectorize must be synced. */
  vectorizeRuntimes: Set<Runtime>;
}

function createEffects(): MutationEffects {
  return {
    schedules: [],
    cancels: [],
    storageDeletes: [],
    vectorizeRuntimes: new Set(),
  };
}

/** Minimal structure of the object returned by the official `httpRouter()`. */
interface HttpRouterLike {
  isRouter: true;
  lookup(path: string, method: string): [unknown, string, string] | null;
  getRoutes(): Array<[string, string, unknown]>;
}

/** One HTTP action route match. */
export interface HttpActionMatch {
  handler: unknown;
  method: string;
  routePath: string;
  /** Request path actually used to run the handler (with the /_http prefix removed). */
  requestPath: string;
}

export class Runtime {
  /** Component path of the current runtime (empty string for app), used to build function handles. */
  private readonly handleNamespace: string;
  /** Top-level app Runtime; undefined when this runtime is the app itself. */
  private readonly parentRoot?: Runtime;
  /** Jobs whose remote scheduler call failed in isolated mode and are waiting for a retry. */
  private remoteScheduleRetries: Array<{ runtime: Runtime; job: ScheduledJob }> = [];
  /** Cancelled remote job ids that may still sit in the retry queue. */
  private remoteScheduleCancellations = new Set<string>();
  readonly store: DocumentStore;
  readonly schema: SchemaInfo;
  readonly registry: FunctionRegistry;
  /** File storage service (shared by `ctx.storage` and the dashboard file page). */
  readonly storage: Storage;
  /** Scheduled job store (shared by `ctx.scheduler` and the dashboard scheduled jobs page). */
  readonly scheduler: SchedulerService | D1SchedulerService;
  /** Periodic jobs declared in crons.ts. */
  readonly crons: CronStore;
  /** Deployment snapshot / restore. */
  readonly snapshots: SnapshotService;
  /** Self-hosted usage limits; D1 / SQLite chosen automatically. */
  readonly usageLimits: UsageLimitService;
  /** Self-hosted project metadata / custom domains. */
  readonly project: ProjectService;
  /** Public deployment URL; used by dashboard links and the integrations page. */
  readonly deploymentUrl?: string;
  private readonly integrationFetch: IntegrationFetch;
  private integrationQueue: IntegrationLogEvent[] = [];
  private integrationDrain?: Promise<void>;
  /** Mounted Convex components (name -> child Runtime). */
  readonly components = new Map<string, Runtime>();
  /** The httpRouter exported by convex/http.ts. */
  private readonly httpRouters: HttpRouterLike[] = [];
  private readonly mutex: { run<T>(fn: () => Promise<T> | T): Promise<T> };
  private readonly schedulerMutex = new Mutex();
  /** running / queued counters of the current query / mutation / action calls. */
  private readonly concurrency: Record<ConcurrencyKind, ConcurrencyState> = {
    query: { running: 0, queued: 0 },
    mutation: { running: 0, queued: 0 },
    action: { running: 0, queued: 0 },
  };
  /** Concurrency samples of the last hour, used by the Health Rolling/Queued charts. */
  private readonly concurrencySamples: Record<ConcurrencyKind, ConcurrencySample[]> = {
    query: [],
    mutation: [],
    action: [],
  };
  /**
   * Commit listener.
   *
   * It can be passed at construction time or registered later through
   * `setCommitListener()` — the Bun runtime can only forward commits after its
   * `SyncEngine` exists, which happens after Runtime construction, so this cannot
   * be `readonly`.
   */
  private onCommit?: (version: number) => void;
  private readonly onSchedule?: (runAt: number) => void;
  private readonly verifyToken?: TokenVerifier;
  /** Verifier for external identity providers; locally issued tokens are verified by deploymentJwt. */
  private readonly externalVerifyToken?: TokenVerifier;
  /** Public deployment URL (with the API prefix), used as the local JWT issuer. */
  private readonly cloudUrlValue: string;
  private readonly jwtPrivateKey?: JsonWebKey;
  private jwtSigner?: DeploymentJwtSigner;
  private readonly modules: Record<string, unknown>;
  /** Fully asynchronous D1 query path; undefined in SQLite mode. */
  private readonly asyncStore?: D1AsyncStoreLike;
  private readonly executionLogs: ExecutionLog[] = [];
  private readonly executionLogStore: ExecutionLogStore;
  private readonly vectorizeIndex?: VectorizeIndexLike;
  private readonly vectorizeNamespace: string;
  private readonly remoteStorage?: RemoteStorageLike;
  private readonly remoteScheduler?: RemoteSchedulerLike;
  private vectorizePending: Promise<void> = Promise.resolve();
  private nextLogId = 1;

  constructor(options: RuntimeOptions) {
    this.handleNamespace = options.namespace ?? "";
    this.parentRoot = options.root;
    this.mutex = options.lock ?? new Mutex();
    this.modules = options.modules;
    this.schema =
      options.schema &&
      typeof options.schema === "object" &&
      "tables" in options.schema &&
      (options.schema as { tables?: unknown }).tables instanceof Map
        ? (options.schema as SchemaInfo)
        : readSchema(options.schema as Parameters<typeof readSchema>[0]);
    // System modules need to call back into the Runtime; a holder breaks the
    // construction-order cycle.
    const runtimeHolder: { runtime?: Runtime } = {};
    const systemModules = createSystemModules(() => {
      if (!runtimeHolder.runtime) throw new Error("Runtime is not initialized");
      return runtimeHolder.runtime;
    });
    this.registry = new FunctionRegistry({ ...systemModules, ...options.modules });
    const d1Backend = options.backend === "d1" && options.d1 ? options.d1 : undefined;
    if (!options.store && !options.docStore) {
      throw new Error(
        "Runtime requires `store` or `docStore`: document store implementations are provided by @vultro/docstore-* packages",
      );
    }
    this.store =
      options.store ??
      options.docStore!.create(options.runtime ?? "node", {
        schema: this.schema,
        ...(options.sql ? { sql: options.sql } : {}),
        ...(d1Backend ? { d1: d1Backend } : {}),
        ...(options.postgres ? { postgres: options.postgres.client } : {}),
        ...(options.mysql ? { mysql: options.mysql.client } : {}),
      });
    if (!options.store) this.store.initialize();
    this.asyncStore = (this.store as unknown as { isAsync?: boolean }).isAsync
      ? (this.store as unknown as D1AsyncStoreLike)
      : undefined;
    // Execution log persistence: SQLite restores synchronously in the constructor,
    // D1 restores asynchronously in loadBackends().
    this.executionLogStore = new ExecutionLogStore(
      options.sql,
      options.namespace ?? "",
      d1Backend,
    );
    if (!d1Backend) {
      this.restoreExecutionLogs(this.executionLogStore.loadSync());
    }
    // Runtime packages inject a default StorageFactory; when tests / embedded calls
    // have no factory, compose one on the spot from the legacy arguments (SQLite
    // metadata + optional BlobStore).
    this.storage = options.storage
      ? options.storage({
          ...(options.sql ? { sql: options.sql } : {}),
          ...(d1Backend ? { d1: d1Backend } : {}),
          env: options.env ?? {},
          namespace: options.namespace ?? "",
          deploymentUrl: options.deploymentUrl,
          prefix: options.prefix,
        })
      : new StorageService({
          sql: options.sql,
          ...(d1Backend
            ? {
                persistence: new D1StoragePersistence(d1Backend, options.namespace ?? ""),
              }
            : {}),
          deploymentUrl: options.deploymentUrl,
          prefix: options.prefix,
          namespace: options.namespace,
          blobs: options.blobs,
        });
    this.scheduler = d1Backend
      ? new D1SchedulerService(d1Backend, options.namespace ?? "")
      : new SchedulerService(options.sql, options.namespace);
    this.crons = d1Backend
      ? new D1CronService(d1Backend, options.namespace ?? "")
      : new CronService(options.sql, options.namespace);
    this.snapshots = new SnapshotService(
      this,
      options.sql,
      d1Backend ? new D1SnapshotPersistence(d1Backend) : undefined,
    );
    this.usageLimits = new UsageLimitService(options.sql, d1Backend);
    this.project = new ProjectService(
      options.sql,
      options.deploymentUrl,
      d1Backend,
      options.cloudflare,
      options.cloudAccount,
    );
    this.vectorizeIndex = options.vectorize?.index;
    this.vectorizeNamespace = options.vectorize?.namespace ?? "vultro";
    this.remoteStorage = options.remote?.storage;
    this.remoteScheduler = options.remote?.scheduler;
    this.deploymentUrl = options.deploymentUrl;
    this.integrationFetch =
      options.integrationFetch ??
      ((input, init) => globalThis.fetch(input as RequestInfo, init));
    this.onCommit = options.onCommit;
    this.onSchedule = options.onSchedule;
    this.cloudUrlValue = resolveCloudUrl(options);
    this.jwtPrivateKey =
      options.jwt?.privateKey ??
      readDeploymentPrivateKey(readEnv("VULTRO_JWT_PRIVATE_KEY"));
    this.externalVerifyToken = options.verifyToken;
    // Locally issued access tokens must verify within the same deployment; external
    // provider (Clerk / OIDC) verifiers still take precedence and neither affects
    // the other.
    this.verifyToken = (token) => this.verifyAnyToken(token);
    // Note: the Runtime never writes process.env.CONVEX_CLOUD_URL. One process may
    // host several Runtimes (tests, embedded deployments) and a global assignment
    // would let the later one overwrite the earlier one. The generated entry
    // initializes it from its own deploymentUrl / prefix before creating the Runtime.
    // The D1 cron table must be loaded in the ready phase before the crons.ts
    // declarations are synced into it.
    if (!d1Backend) this.syncCronSpecs(options.modules);
    this.collectHttpRouters(options.modules);
    runtimeHolder.runtime = this;
  }

  /** Collects the httpRouter of each module (its default export). */
  private collectHttpRouters(modules: Record<string, unknown>): void {
    const seen = new Set<unknown>();
    for (const moduleValue of Object.values(modules)) {
      for (const candidate of [
        moduleValue,
        (moduleValue as { default?: unknown })?.default,
      ]) {
        if (!candidate || typeof candidate !== "object" || seen.has(candidate)) continue;
        seen.add(candidate);
        const router = candidate as Partial<HttpRouterLike>;
        if (router.isRouter === true && typeof router.lookup === "function") {
          this.httpRouters.push(router as HttpRouterLike);
        }
      }
    }
  }

  /**
   * Syncs the crons.ts declarations into the database and validates the target functions.
   *
   * As in Convex, crons can only schedule mutations / actions; a misconfiguration
   * should fail at startup rather than silently failing at some later time.
   */
  private syncCronSpecs(modules: Record<string, unknown>): void {
    const specs: CronSpec[] = [];
    const seen = new Set<unknown>();
    for (const moduleValue of Object.values(modules)) {
      for (const candidate of [
        moduleValue,
        (moduleValue as { default?: unknown })?.default,
      ]) {
        if (!candidate || typeof candidate !== "object" || seen.has(candidate)) continue;
        seen.add(candidate);
        const crons = candidate as {
          isCrons?: boolean;
          crons?: Record<
            string,
            { name?: string; args?: unknown[]; schedule?: CronSpec["schedule"] }
          >;
        };
        if (!crons.isCrons || !crons.crons) continue;
        for (const [name, entry] of Object.entries(crons.crons)) {
          if (!entry?.name || !entry.schedule) {
            throw new Error(`Cron "${name}" is missing a function reference or schedule`);
          }
          const fn = this.registry.get(entry.name);
          if (!fn) {
            throw new Error(`Cron "${name}" references unknown function "${entry.name}"`);
          }
          if (fn.kind !== "mutation" && fn.kind !== "action") {
            throw new Error(
              `Cron "${name}" must call a mutation or action, got ${fn.kind}`,
            );
          }
          const rawArgs = Array.isArray(entry.args) ? entry.args[0] : entry.args;
          const decoded = rawArgs === undefined ? {} : jsonToConvex(rawArgs);
          if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
            throw new Error(`Cron "${name}" arguments must decode to an object`);
          }
          specs.push({
            name,
            path: entry.name,
            args: decoded as Record<string, unknown>,
            schedule: entry.schedule,
          });
        }
      }
    }
    // Sync even when specs is empty: when crons.ts or the last cron is deleted from
    // the code, the stale database rows must be removed too, otherwise deleted jobs
    // keep running.
    this.crons.sync(specs);
  }

  /** Shared transaction lock; component Runtimes must reuse it. */
  get lock(): { run<T>(fn: () => Promise<T> | T): Promise<T> } {
    return this.mutex;
  }

  /** Current latest commit version. */
  get version(): number {
    return this.store.commitTs;
  }

  /**
   * Registers the commit listener.
   *
   * Every successful commit (mutation / dashboard write) invokes it with the commit
   * version so changes can be broadcast to WebSocket subscribers. Registering again
   * replaces the previous listener.
   *
   * Why late registration is needed: the Bun runtime must assemble its `SyncEngine`
   * before it can forward commits, and `SyncEngine` depends on `createHttpApi`
   * (which depends on the Runtime), forming a construction-order cycle. CF does not
   * have this problem because VultroDO can close over `this.notifySync` while it is
   * constructed.
   */
  setCommitListener(listener: (version: number) => void): void {
    this.onCommit = listener;
  }

  /**
   * Runs a public query. The HTTP entry point only allows public functions.
   */
  async runPublicQuery(
    path: string,
    args: Record<string, unknown>,
    options: RunOptions = {},
  ): Promise<QueryResult> {
    const target = this.resolveRuntimeTarget(options.componentPath, options.rootScoped);
    const fn = target.registry.require(path, "query");
    target.assertPublic(fn, options.allowSystem);
    const { componentPath: _ignored, rootScoped: _ignoredRoot, ...rest } = options;
    return target.runQuery(path, args, rest);
  }

  /** Runs a public mutation. */
  async runPublicMutation(
    path: string,
    args: Record<string, unknown>,
    options: {
      notify?: boolean;
      identity?: unknown;
      allowSystem?: boolean;
      componentPath?: string;
      rootScoped?: boolean;
    } = {},
  ): Promise<RunResult> {
    const target = this.resolveRuntimeTarget(options.componentPath, options.rootScoped);
    const fn = target.registry.require(path, "mutation");
    target.assertPublic(fn, options.allowSystem);
    const { componentPath: _ignored, rootScoped: _ignoredRoot, ...rest } = options;
    return target.runMutation(path, args, rest);
  }

  /** Runs a public action. */
  async runPublicAction(
    path: string,
    args: Record<string, unknown>,
    options: RunOptions = {},
  ): Promise<QueryResult> {
    const target = this.resolveRuntimeTarget(options.componentPath, options.rootScoped);
    const fn = target.registry.require(path, "action");
    target.assertPublic(fn, options.allowSystem);
    const { componentPath: _ignored, rootScoped: _ignoredRoot, ...rest } = options;
    return target.runAction(path, args, rest);
  }

  /**
   * Handles the upload URL: the token records the namespace, so the request is
   * routed to the matching component or app storage.
   */
  async handleStorageUpload(request: Request, token: string): Promise<Response> {
    const namespace = token ? this.storage.consumeUploadToken(token) : null;
    const target =
      namespace === null
        ? undefined
        : namespace === ""
          ? this.storage
          : this.component(namespace)?.storage;
    if (!target) {
      return new Response(JSON.stringify({ error: "Invalid or expired upload token" }), {
        status: 401,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "access-control-allow-origin": "*",
        },
      });
    }
    return target.handleUploadBody(request);
  }

  /** Handles the download URL: component files are routed through `?component=` to the matching StorageService. */
  async handleStorageDownload(
    storageId: string,
    componentName?: string,
  ): Promise<Response> {
    const target =
      componentName && componentName !== ""
        ? this.component(componentName)?.storage
        : this.storage;
    if (!target) {
      return new Response(JSON.stringify({ error: "File not found" }), {
        status: 404,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "access-control-allow-origin": "*",
        },
      });
    }
    return await target.handleDownload(storageId);
  }

  /**
   * Looks up a component Runtime by path.
   *
   * Supports `parent.child` (preferred, consistent with `componentPath` / the
   * dashboard) and also `parent/child` so internals can look tables up directly by
   * their physical prefix.
   */
  component(name: string): Runtime | undefined {
    const parts = name.split(/[./]/).filter(Boolean);
    if (parts.length === 0) return undefined;
    let current: Runtime = this;
    for (const part of parts) {
      const next = current.components.get(part);
      if (!next) return undefined;
      current = next;
    }
    return current === this ? undefined : current;
  }

  /** Runs a query inside the given component. */
  async runComponentQuery(
    componentName: string,
    path: string,
    args: Record<string, unknown>,
    options: RunOptions = {},
  ): Promise<QueryResult> {
    const component = this.component(componentName);
    if (!component) throw new Error(`Component "${componentName}" is not mounted`);
    return component.runPublicQuery(path, args, options);
  }

  /** Runs a mutation inside the given component. */
  async runComponentMutation(
    componentName: string,
    path: string,
    args: Record<string, unknown>,
    options: { notify?: boolean; identity?: unknown; allowSystem?: boolean } = {},
  ): Promise<RunResult> {
    const component = this.component(componentName);
    if (!component) throw new Error(`Component "${componentName}" is not mounted`);
    return component.runPublicMutation(path, args, options);
  }

  /** Runs an action inside the given component. */
  async runComponentAction(
    componentName: string,
    path: string,
    args: Record<string, unknown>,
    options: RunOptions = {},
  ): Promise<QueryResult> {
    const component = this.component(componentName);
    if (!component) throw new Error(`Component "${componentName}" is not mounted`);
    return component.runPublicAction(path, args, options);
  }

  /** Top-level app Runtime; component runtimes resolve absolute function handles through it. */
  get root(): Runtime {
    return this.parentRoot ?? this;
  }

  /** Public deployment URL (including the API prefix). */
  get cloudUrl(): string {
    return this.cloudUrlValue;
  }

  /**
   * Local deployment JWT signer.
   *
   * Component Runtimes also expose `ctx.auth.signJwt`, and all components share the
   * top-level Runtime's keys, so a client token verifies in the app and in every
   * component.
   */
  get deploymentJwtSigner(): DeploymentJwtSigner {
    if (this.parentRoot) return this.parentRoot.deploymentJwtSigner;
    if (!this.jwtSigner) {
      this.jwtSigner = new DeploymentJwtSigner(this.jwtPrivateKey);
    }
    return this.jwtSigner;
  }

  /** Public JWKS of the current deployment (for `/.well-known/jwks.json`). */
  deploymentJwks(): Promise<JwksDocument> {
    return this.deploymentJwtSigner.jwks();
  }

  /** Current namespace (empty for the app). */
  get namespace(): string {
    return this.handleNamespace;
  }

  /**
   * Resolves the target runtime of a component reference.
   *
   * - ordinary component references: looked up downwards from the current runtime;
   * - function handles (rootScoped): looked up from the top-level app, where an
   *   empty path means the app itself.
   */
  private resolveRuntimeTarget(
    componentPath: string | undefined,
    rootScoped: boolean | undefined,
  ): Runtime {
    const base = rootScoped ? this.root : this;
    if (!componentPath) return base;
    const target = base.component(componentPath);
    if (!target) {
      throw new Error(`Component "${componentPath}" is not mounted`);
    }
    return target;
  }

  /** Whether a JWT verifier is configured. */
  get authEnabled(): boolean {
    return this.verifyToken !== undefined;
  }

  /** Verifies a Bearer token; returns null when no verifier is configured or the token is invalid. */
  async authenticate(token: string | undefined): Promise<UserIdentity | null> {
    if (!token || !this.verifyToken) return null;
    try {
      return await this.verifyToken(token);
    } catch {
      return null;
    }
  }

  /**
   * System UDFs of the official dashboard select the target component with
   * `componentId`.
   *
   * Running them on the parent Runtime would make `ctx.db` point at the app tables;
   * this forwards the whole call to the component Runtime before the transaction
   * lock is taken, so getSchemas / paginatedTableDocuments / addDocument naturally
   * use the component's scoped store and its own transaction.
   */
  private systemComponentTarget(
    path: string,
    args: Record<string, unknown>,
  ): Runtime | undefined {
    if (!path.startsWith("_system/")) return undefined;
    // Only system UDFs that browse / edit data per component need to switch to the
    // component Runtime. Files, scheduled jobs, crons, history and module lists are
    // aggregated by the parent Runtime, whose implementation already reads
    // args.componentId and must not be forwarded away here.
    const dataPaths = new Set([
      "_system/frontend/getSchemas",
      "_system/frontend/schemaValidationProgress",
      "_system/frontend/getTableMapping",
      "_system/frontend/indexes",
      "_system/frontend/tableSize",
      "_system/frontend/paginatedTableDocuments",
      "_system/frontend/runCustomQuery",
      "_system/frontend/getById",
      "_system/frontend/listById",
      "_system/frontend/addDocument",
      "_system/frontend/patchDocumentsFields",
      "_system/frontend/replaceDocument",
      "_system/frontend/deleteDocuments",
      "_system/frontend/clearTablePage",
      // Scheduling: only the component's own scheduler / registry can validate
      // component function paths.
      "_system/frontend/scheduler",
    ]);
    if (!dataPaths.has(path.split(":")[0]!)) return undefined;
    const componentId = (args as { componentId?: unknown }).componentId;
    if (typeof componentId !== "string" || componentId === "") return undefined;
    return this.component(componentId);
  }

  /**
   * Runs a query.
   *
   * A query must be read-only; calling a write method inside one fails directly in
   * `Transaction.assertWritable`.
   */
  /**
   * Serializes query / mutation execution and records the running / queued metrics.
   *
   * The Runtime uses a Mutex to serialize transactions; `queued` counts requests
   * waiting for the Mutex and `running` counts requests already inside a transaction.
   */
  private async runSerialized<T>(
    kind: ConcurrencyKind,
    fn: () => Promise<T> | T,
  ): Promise<T> {
    const state = this.concurrency[kind];
    state.queued += 1;
    this.recordConcurrencySample(kind);
    let acquired = false;
    try {
      return await this.mutex.run(async () => {
        acquired = true;
        state.queued = Math.max(0, state.queued - 1);
        state.running += 1;
        this.recordConcurrencySample(kind);
        try {
          return await fn();
        } finally {
          state.running = Math.max(0, state.running - 1);
          this.recordConcurrencySample(kind);
        }
      });
    } finally {
      // The Mutex threw before entering the callback, so the queued count was never
      // decremented.
      if (!acquired) {
        state.queued = Math.max(0, state.queued - 1);
        this.recordConcurrencySample(kind);
      }
    }
  }

  private recordConcurrencySample(kind: ConcurrencyKind): void {
    const state = this.concurrency[kind];
    const samples = this.concurrencySamples[kind];
    const now = Date.now();
    const last = samples[samples.length - 1];
    if (
      last &&
      last.running === state.running &&
      last.queued === state.queued &&
      now - last.ts < 1_000
    ) {
      return;
    }
    samples.push({ ts: now, running: state.running, queued: state.queued });
    const cutoff = now - 60 * 60 * 1000;
    while (samples.length > 0 && samples[0]!.ts < cutoff) samples.shift();
  }

  /**
   * Builds the bucketed series required by the official
   * `/api/app_metrics/function_concurrency`.
   * Returns `running` / `queued` groups, each split into one series per function kind.
   */
  getConcurrencyTimeseries(
    start: number,
    end: number,
    numBuckets: number,
  ): Record<string, ConcurrencyTimeseriesPoint[]> {
    const buckets = Math.max(1, Math.min(240, Math.trunc(numBuckets) || 60));
    const span = Math.max(1, end - start);
    const result: Record<string, ConcurrencyTimeseriesPoint[]> = {};
    const kinds: Array<[ConcurrencyKind, string]> = [
      ["query", "Query"],
      ["mutation", "Mutation"],
      ["action", "Action"],
    ];
    for (const [kind, label] of kinds) {
      const samples = this.concurrencySamples[kind];
      // Without any sample return an empty series so the official / local Health page
      // stays in its empty state.
      if (samples.length === 0) continue;
      for (const stateName of ["running", "queued"] as const) {
        const points: ConcurrencyTimeseriesPoint[] = [];
        let cursor = 0;
        let current = 0;
        for (let index = 0; index < buckets; index++) {
          const bucketStart = start + (span * index) / buckets;
          const bucketEnd = start + (span * (index + 1)) / buckets;
          let max = 0;
          while (cursor < samples.length && samples[cursor]!.ts <= bucketEnd) {
            const sample = samples[cursor]!;
            if (sample.ts >= bucketStart) current = sample[stateName];
            cursor += 1;
            max = Math.max(max, current);
          }
          const secs = Math.floor(bucketEnd / 1000);
          points.push([
            {
              secs_since_epoch: secs,
              nanos_since_epoch: Math.floor((bucketEnd % 1000) * 1_000_000),
            },
            max,
          ]);
        }
        result[`outstanding_functions:isolate:${label}:${stateName}`] = points;
      }
    }
    return result;
  }

  async runQuery(
    path: string,
    args: Record<string, unknown>,
    options: RunOptions = {},
  ): Promise<QueryResult> {
    if (options.componentPath || options.rootScoped) {
      const target = this.resolveRuntimeTarget(options.componentPath, options.rootScoped);
      const { componentPath: _ignored, rootScoped: _ignoredRoot, ...rest } = options;
      return target.runQuery(path, args, rest);
    }
    const componentTarget = this.systemComponentTarget(path, args);
    if (componentTarget) return componentTarget.runQuery(path, args, options);
    const fn = this.registry.require(path, "query");
    const decodedArgs = this.prepareArgs(fn, args);
    const started = Date.now();

    try {
      const outcome = await this.runSerialized("query", async () => {
        const tx = this.createReadTransaction();
        const executed = await captureConsole(() =>
          this.executeQueryHandler(fn, tx, decodedArgs, path, options.identity),
        );
        return {
          result: executed.result,
          logLines: executed.logLines,
          usage: this.usageFromTransaction(tx),
        };
      });
      this.recordExecution({
        path,
        kind: "query",
        status: "success",
        durationMs: Date.now() - started,
        logLines: outcome.logLines,
        usageStats: outcome.usage,
        args: this.argsForLog(decodedArgs),
        returnBytes: this.resultBytes(outcome.result),
        caller: options.allowSystem ? "internal" : "client",
        identityType: options.identity ? "user" : "anonymous",
      });
      return {
        result: outcome.result,
        logLines: outcome.logLines.map(formatClientLogLine),
      };
    } catch (error) {
      this.recordExecution({
        path,
        kind: "query",
        status: "error",
        durationMs: Date.now() - started,
        error: messageOf(error),
        logLines: this.logLinesFromError(error),
        args: this.argsForLog(decodedArgs),
        caller: options.allowSystem ? "internal" : "client",
        identityType: options.identity ? "user" : "anonymous",
      });
      throw error;
    }
  }

  /**
   * Runs a batch of queries over one consistent read-only snapshot.
   *
   * A WebSocket broadcast refreshes all subscriptions of a connection at once. If
   * each query acquired the lock separately, a commit could land between two of
   * them and the client would see the result of "half a transaction". The lock is
   * therefore acquired once and a single read-only transaction covers the batch, so
   * all results correspond to the same version.
   */
  async runQueryBatch(
    queries: BatchQuery[],
    options: { identity?: unknown; allowSystem?: boolean } = {},
  ): Promise<BatchQueryResult[]> {
    return this.runSerialized("query", async () => {
      const tx = this.createReadTransaction();
      const results: BatchQueryResult[] = [];
      for (const query of queries) {
        try {
          const fn = this.registry.require(query.path, "query");
          if (query.publicOnly && !fn.isPublic && !(options.allowSystem && fn.isSystem)) {
            throw new Error(
              `Function "${query.path}" is internal and cannot be subscribed from the public API`,
            );
          }
          const args = this.prepareArgs(fn, query.args);
          // The system UDF `componentId` must switch to the component Runtime. Reuse
          // the parent transaction's commitTs but read the component's own scoped
          // store, so component tables are never mistaken for app tables.
          const target = this.systemComponentTarget(fn.path, args);
          if (target && target !== this) {
            const targetFn = target.registry.require(query.path, "query");
            const targetArgs = target.prepareArgs(targetFn, query.args);
            const targetTx = target.createReadTransaction(tx.commitTs);
            const result = await target.executeQueryHandler(
              targetFn,
              targetTx,
              targetArgs,
              targetFn.path,
              options.identity,
            );
            results.push({ path: query.path, ok: true, result });
            continue;
          }
          const result = await this.executeQueryHandler(
            fn,
            tx,
            args,
            fn.path,
            options.identity,
          );
          results.push({ path: query.path, ok: true, result });
        } catch (error) {
          results.push({ path: query.path, ok: false, error });
        }
      }
      return results;
    });
  }

  /**
   * Runs a mutation.
   *
   * - allocate the commit timestamp and create the write transaction inside the mutex;
   * - commit once the user function returns successfully;
   * - if the user function throws, drop the transaction object and leave no writes behind.
   */
  async runMutation(
    path: string,
    args: Record<string, unknown>,
    options: {
      notify?: boolean;
      identity?: unknown;
      allowSystem?: boolean;
      componentPath?: string;
      rootScoped?: boolean;
    } = {},
  ): Promise<RunResult> {
    if (options.componentPath || options.rootScoped) {
      const target = this.resolveRuntimeTarget(options.componentPath, options.rootScoped);
      const { componentPath: _ignored, rootScoped: _ignoredRoot, ...rest } = options;
      return target.runMutation(path, args, rest);
    }
    const componentTarget = this.systemComponentTarget(path, args);
    if (componentTarget) return componentTarget.runMutation(path, args, options);
    const fn = this.registry.require(path, "mutation");
    const decodedArgs = this.prepareArgs(fn, args);
    if (!path.startsWith("_system/")) {
      const disabled = this.usageLimits.checkDisabled(this.getAllExecutionLogs(5000));
      if (disabled) {
        throw new Error(
          `Deployment usage limit exceeded for ${disabled.metric} (${disabled.window})`,
        );
      }
    }
    const started = Date.now();

    try {
      const effects = createEffects();
      const outcome = await this.runSerialized("mutation", async () => {
        const commitTs = this.store.nextCommitTs();
        const tx = this.createWriteTransaction(commitTs);
        const executed = await captureConsole(() =>
          this.executeMutationHandler(
            fn,
            tx,
            decodedArgs,
            path,
            options.identity,
            effects,
          ),
        );
        const writes = tx.pendingWrites();
        await tx.commit();
        // Queue Vectorize writes in commit order inside the transaction lock, so a
        // later commit cannot be overwritten by an older write.
        this.queueVectorizeWrites(writes);
        for (const runtime of effects.vectorizeRuntimes) {
          if (runtime !== this) runtime.queueVectorizeWrites(writes);
        }
        await this.flushBackends();
        if (options.notify !== false) this.onCommit?.(commitTs);
        return {
          result: executed.result,
          version: commitTs,
          logLines: executed.logLines,
          usage: this.usageFromTransaction(tx),
          writes,
        };
      });
      await this.applyEffects(effects);
      const vectorizeRuntimes = new Set<Runtime>([this, ...effects.vectorizeRuntimes]);
      for (const runtime of vectorizeRuntimes) {
        await runtime.flushVectorize();
      }
      await this.flushBackends();
      this.recordExecution({
        path,
        kind: "mutation",
        status: "success",
        durationMs: Date.now() - started,
        version: outcome.version,
        logLines: outcome.logLines,
        usageStats: outcome.usage,
        args: this.argsForLog(decodedArgs),
        returnBytes: this.resultBytes(outcome.result),
        caller: options.allowSystem ? "internal" : "client",
        identityType: options.identity ? "user" : "anonymous",
      });
      return {
        result: outcome.result,
        version: outcome.version,
        logLines: outcome.logLines.map(formatClientLogLine),
      };
    } catch (error) {
      this.recordExecution({
        path,
        kind: "mutation",
        status: "error",
        durationMs: Date.now() - started,
        error: messageOf(error),
        logLines: this.logLinesFromError(error),
        args: this.argsForLog(decodedArgs),
        caller: options.allowSystem ? "internal" : "client",
        identityType: options.identity ? "user" : "anonymous",
      });
      throw error;
    }
  }

  /**
   * Runs an action.
   *
   * Actions hold no transaction and give no atomicity guarantee; they trigger one or
   * more independent transactions through ctx.runMutation. This matches Convex's
   * action semantics.
   */
  async runAction(
    path: string,
    args: Record<string, unknown>,
    options: RunOptions = {},
  ): Promise<QueryResult> {
    if (options.componentPath || options.rootScoped) {
      const target = this.resolveRuntimeTarget(options.componentPath, options.rootScoped);
      const { componentPath: _ignored, rootScoped: _ignoredRoot, ...rest } = options;
      return target.runAction(path, args, rest);
    }
    const fn = this.registry.require(path, "action");
    const decodedArgs = this.prepareArgs(fn, args);
    if (!path.startsWith("_system/")) {
      const disabled = this.usageLimits.checkDisabled(this.getAllExecutionLogs(5000));
      if (disabled) {
        throw new Error(
          `Deployment usage limit exceeded for ${disabled.metric} (${disabled.window})`,
        );
      }
    }
    const started = Date.now();
    try {
      this.concurrency.action.running += 1;
      this.recordConcurrencySample("action");
      const executed = await captureConsole(async () => {
        const ctx = this.createActionContext(path, decodedArgs, options.identity);
        const result = normalizeResult(
          await withHandleNamespace(this.namespace, () =>
            fn.handler(ctx as never, decodedArgs as never),
          ),
        );
        this.validateReturn(fn, result);
        return result;
      }).finally(() => {
        this.concurrency.action.running = Math.max(
          0,
          this.concurrency.action.running - 1,
        );
        this.recordConcurrencySample("action");
      });
      this.recordExecution({
        path,
        kind: "action",
        status: "success",
        durationMs: Date.now() - started,
        logLines: executed.logLines,
        usageStats: {
          ...emptyUsageStats(),
          networkEgressBytes: this.resultBytes(executed.result),
        },
        args: this.argsForLog(decodedArgs),
        returnBytes: this.resultBytes(executed.result),
        caller: options.allowSystem ? "internal" : "client",
        identityType: options.identity ? "user" : "anonymous",
      });
      return {
        result: executed.result,
        logLines: executed.logLines.map(formatClientLogLine),
      };
    } catch (error) {
      this.recordExecution({
        path,
        kind: "action",
        status: "error",
        durationMs: Date.now() - started,
        error: messageOf(error),
        logLines: this.logLinesFromError(error),
        args: this.argsForLog(decodedArgs),
        caller: options.allowSystem ? "internal" : "client",
        identityType: options.identity ? "user" : "anonymous",
      });
      throw error;
    }
  }

  /**
   * Runs a callback directly inside a write transaction.
   *
   * This backs `t.run()` in the `@vultro/test` package:
   * - the callback receives a real mutation ctx (with `db` / `auth` / `runQuery` and so on);
   * - a normal return commits, a throw rolls back the whole transaction;
   * - returns `{ result, version }`.
   */
  async runDirect<T>(
    handler: (ctx: any) => T | Promise<T>,
    options: RunOptions = {},
  ): Promise<{ result: T; version: number }> {
    const started = Date.now();
    try {
      const effects = createEffects();
      const outcome = await this.runSerialized("mutation", async () => {
        const commitTs = this.store.nextCommitTs();
        const tx = this.createWriteTransaction(commitTs);
        const ctx = this.createMutationContext(tx, "test:run", options.identity, effects);
        const result = await handler(ctx);
        await tx.commit();
        await this.flushBackends();
        this.onCommit?.(commitTs);
        return { result, version: commitTs };
      });
      await this.applyEffects(effects);
      await this.flushBackends();
      this.recordExecution({
        path: "test:run",
        kind: "mutation",
        status: "success",
        durationMs: Date.now() - started,
        version: outcome.version,
      });
      return outcome;
    } catch (error) {
      this.recordExecution({
        path: "test:run",
        kind: "mutation",
        status: "error",
        durationMs: Date.now() - started,
        error: messageOf(error),
      });
      throw error;
    }
  }

  // --------------------------------------------------------------------------
  // Deployment snapshot / restore
  // --------------------------------------------------------------------------

  /** Scans a table asynchronously; D1 mode reads D1 directly without a mirror. */
  async scanTableAsync(tableName: string): Promise<Doc[]> {
    const table = this.store.getTable(tableName);
    return this.asyncStore
      ? await this.asyncStore.scanAsync(table)
      : this.store.scan(table);
  }

  async countDocumentsAsync(tableName: string): Promise<number> {
    return (await this.scanTableAsync(tableName)).length;
  }

  /** Exports every table of the current Runtime (a component Runtime only exports its own). */
  async exportTables(): Promise<Array<{ name: string; docs: unknown[] }>> {
    const result: Array<{ name: string; docs: unknown[] }> = [];
    for (const name of this.schema.order) {
      result.push({
        name,
        docs: (await this.scanTableAsync(name)).map((doc) => convexToJson(doc)),
      });
    }
    return result;
  }

  /** Asynchronous history query; D1 mode reads `_vultro_history` directly. */
  async listHistoryAsync(options: Parameters<DocumentStore["listHistory"]>[0] = {}) {
    const store = this.asyncStore as unknown as
      | {
          listHistoryAsync?: (
            options: Parameters<DocumentStore["listHistory"]>[0],
          ) => ReturnType<DocumentStore["listHistory"]>;
        }
      | undefined;
    return store?.listHistoryAsync
      ? await store.listHistoryAsync(options)
      : this.store.listHistory(options);
  }

  async countHistoryAsync(): Promise<number> {
    const store = this.asyncStore as unknown as
      { countHistoryAsync?: () => Promise<number> } | undefined;
    return store?.countHistoryAsync
      ? await store.countHistoryAsync()
      : this.store.countHistory();
  }

  /**
   * Replaces every table of the current Runtime with a snapshot.
   *
   * - validate all table names and documents before opening the transaction;
   * - clear the existing tables and restore with the original ID / _creationTime;
   * - any document failing schema validation rolls back the whole transaction.
   */
  async restoreTables(
    tables: Array<{ name: string; docs: unknown[] }>,
  ): Promise<{ tables: number; documents: number; version: number }> {
    const byName = new Map<string, Record<string, unknown>[]>();
    for (const entry of tables) {
      if (!this.schema.tables.has(entry.name)) {
        throw new Error(`Snapshot references unknown table "${entry.name}"`);
      }
      const docs = entry.docs.map((doc) => {
        const decoded = jsonToConvex(doc);
        if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
          throw new Error(`Snapshot document in "${entry.name}" must be an object`);
        }
        return decoded as Record<string, unknown>;
      });
      byName.set(entry.name, docs);
    }

    const started = Date.now();
    try {
      const outcome = await this.mutex.run(async () => {
        const commitTs = this.store.nextCommitTs();
        const tx = this.createWriteTransaction(commitTs);
        for (const tableName of this.schema.order) {
          for (const doc of await tx.scan(tableName)) {
            await tx.delete(tableName, doc._id);
          }
        }
        let documents = 0;
        for (const [tableName, docs] of byName) {
          for (const doc of docs) {
            await tx.restore(tableName, doc);
            documents += 1;
          }
        }
        await tx.commit();
        await this.flushBackends();
        this.onCommit?.(commitTs);
        return { documents, version: commitTs };
      });
      this.recordExecution({
        path: "snapshot:restore",
        kind: "dashboard",
        status: "success",
        durationMs: Date.now() - started,
        version: outcome.version,
      });
      return {
        tables: byName.size,
        documents: outcome.documents,
        version: outcome.version,
      };
    } catch (error) {
      this.recordExecution({
        path: "snapshot:restore",
        kind: "dashboard",
        status: "error",
        durationMs: Date.now() - started,
        error: messageOf(error),
      });
      throw error;
    }
  }

  // --------------------------------------------------------------------------
  // --------------------------------------------------------------------------
  // Dashboard data access
  // --------------------------------------------------------------------------

  /** Most recent execution logs, newest first. */
  getExecutionLogs(limit = 100): ExecutionLog[] {
    const count = Math.max(1, Math.min(limit, 500));
    return this.executionLogs.slice(-count).reverse();
  }

  /**
   * Aggregates the execution logs of the app + components for the official dashboard
   * Logs stream.
   *
   * Component logs carry a `component` field; system UDFs / dashboard writes are not
   * shown as user logs, so the Logs page is not flooded with system calls.
   */
  getAllExecutionLogs(limit = 1000): Array<ExecutionLog & { component?: string }> {
    const collect = (
      runtime: Runtime,
      component?: string,
    ): Array<ExecutionLog & { component?: string }> =>
      runtime.executionLogs
        .filter(
          (entry) =>
            !entry.path.startsWith("_system/") &&
            entry.kind !== "dashboard" &&
            !entry.path.startsWith("snapshot:") &&
            !entry.path.startsWith("dashboard:"),
        )
        .map((entry) => ({ ...entry, ...(component ? { component } : {}) }));

    const all = collect(this);
    const walk = (owner: Runtime, prefix: string): void => {
      for (const [name, component] of owner.components) {
        const path = prefix ? `${prefix}.${name}` : name;
        all.push(...collect(component, path));
        walk(component, path);
      }
    };
    walk(this, "");
    all.sort((a, b) => b.at - a.at || b.id - a.id);
    return all.slice(0, Math.max(1, Math.min(limit, 5000)));
  }

  /**
   * Aggregates usage stats from recent execution logs.
   *
   * The dashboard's single-call details use `log.usageStats` directly; this summary
   * feeds `/api/usage` with readable metrics such as "function calls / errors /
   * duration / documents read and written".
   */
  usageStats(limit = 500): {
    totals: {
      invocations: number;
      errors: number;
      totalDurationMs: number;
      averageDurationMs: number;
      logLines: number;
      databaseReadDocuments: number;
      databaseWriteDocuments: number;
      databaseReadBytes: number;
      databaseWriteBytes: number;
      networkEgressBytes: number;
    };
    functions: Array<{
      path: string;
      component: string | null;
      invocations: number;
      errors: number;
      totalDurationMs: number;
      averageDurationMs: number;
      logLines: number;
    }>;
  } {
    const entries = this.getAllExecutionLogs(limit).filter(
      (entry) => entry.kind !== "dashboard",
    );
    const totals = {
      invocations: entries.length,
      errors: 0,
      totalDurationMs: 0,
      averageDurationMs: 0,
      logLines: 0,
      databaseReadDocuments: 0,
      databaseWriteDocuments: 0,
      databaseReadBytes: 0,
      databaseWriteBytes: 0,
      networkEgressBytes: 0,
    };
    const byFunction = new Map<
      string,
      {
        path: string;
        component: string | null;
        invocations: number;
        errors: number;
        totalDurationMs: number;
        averageDurationMs: number;
        logLines: number;
      }
    >();

    for (const entry of entries) {
      const component = entry.component ?? null;
      totals.errors += entry.status === "error" ? 1 : 0;
      totals.totalDurationMs += entry.durationMs;
      totals.logLines += entry.logLines.length;
      totals.databaseReadDocuments += entry.usageStats.databaseReadDocuments;
      totals.databaseWriteDocuments += entry.usageStats.databaseWriteDocuments;
      totals.databaseReadBytes += entry.usageStats.databaseReadBytes;
      totals.databaseWriteBytes += entry.usageStats.databaseWriteBytes;
      totals.networkEgressBytes += entry.usageStats.networkEgressBytes;

      const key = `${component ?? ""}:${entry.path}`;
      const bucket = byFunction.get(key) ?? {
        path: entry.path,
        component,
        invocations: 0,
        errors: 0,
        totalDurationMs: 0,
        averageDurationMs: 0,
        logLines: 0,
      };
      bucket.invocations += 1;
      bucket.errors += entry.status === "error" ? 1 : 0;
      bucket.totalDurationMs += entry.durationMs;
      bucket.logLines += entry.logLines.length;
      byFunction.set(key, bucket);
    }

    totals.averageDurationMs =
      totals.invocations > 0
        ? Math.round(totals.totalDurationMs / totals.invocations)
        : 0;
    const functions = [...byFunction.values()]
      .map((bucket) => ({
        ...bucket,
        averageDurationMs:
          bucket.invocations > 0
            ? Math.round(bucket.totalDurationMs / bucket.invocations)
            : 0,
      }))
      .sort((a, b) => b.invocations - a.invocations || a.path.localeCompare(b.path));
    return { totals, functions };
  }

  /** Clears the dashboard execution logs. */
  clearExecutionLogs(): void {
    this.executionLogs.length = 0;
    this.executionLogStore.clear();
    this.nextLogId = 1;
  }

  /**
   * Merges persisted logs back into memory.
   *
   * New logs may already have been written during recovery (for example while D1
   * cold-starts), so deduplicate by id, sort by time and keep the latest 500;
   * `nextLogId` becomes max id + 1 to avoid primary key conflicts after a restart.
   */
  private restoreExecutionLogs(persisted: ExecutionLog[]): void {
    if (persisted.length === 0) return;
    const byId = new Map<number, ExecutionLog>();
    for (const log of persisted) byId.set(log.id, log);
    for (const log of this.executionLogs) byId.set(log.id, log);
    const merged = [...byId.values()].sort((a, b) => a.id - b.id).slice(-500);
    this.executionLogs.splice(0, this.executionLogs.length, ...merged);
    const maxId = merged.reduce((max, log) => Math.max(max, log.id), 0);
    this.nextLogId = Math.max(this.nextLogId, maxId + 1);
  }

  /** Waits for execution log writes to finish (the D1 async queue). */
  async flushExecutionLogs(): Promise<void> {
    await this.executionLogStore.flush();
    for (const component of this.components.values()) {
      await component.flushExecutionLogs();
    }
  }

  /**
   * Creates a table dynamically (the official dashboard's Create Table).
   *
   * The SQLite / D1 stores persist table numbers themselves; the Runtime then adds
   * the table to its schema so the Dashboard API / snapshot / API tree see it
   * immediately.
   */
  async createTable(name: string): Promise<void> {
    const store = this.store as unknown as {
      createTable?: (name: string) => { name: string; number: number; indexes: unknown };
    };
    if (typeof store.createTable !== "function") {
      throw new Error("Current document store does not support dynamic tables");
    }
    const tableName = name.trim();
    const table = store.createTable(tableName);
    if (!this.schema.tables.has(tableName)) {
      this.schema.tables.set(tableName, {
        name: tableName,
        number: table.number,
        indexes: table.indexes as never,
      });
      this.schema.order.push(tableName);
    }
    await this.flushBackends();
  }

  /** Number of documents in a table. */
  countDocuments(tableName: string): number {
    return this.store.count(this.store.getTable(tableName));
  }

  /** Total document count of all tables; D1 uses it at cold start to see whether local data is empty. */
  documentCount(): number {
    return this.schema.order.reduce(
      (total, tableName) => total + this.countDocuments(tableName),
      0,
    );
  }

  /**
   * Reads table data for dashboard display.
   *
   * Currently implemented as "scan + JS filter". Play data is tiny, so this lets
   * search cover every field; it can later be replaced by SQL LIKE / FTS without
   * changing the dashboard API.
   */
  async listDocuments(
    tableName: string,
    options: { limit?: number; offset?: number; search?: string } = {},
  ): Promise<{ docs: Doc[]; total: number; limit: number; offset: number }> {
    let docs = await this.scanTableAsync(tableName);
    const search = options.search?.trim().toLowerCase();
    if (search) {
      docs = docs.filter((doc) =>
        JSON.stringify(convexToJson(doc)).toLowerCase().includes(search),
      );
    }
    docs.sort((a, b) => a._creationTime - b._creationTime || a._id.localeCompare(b._id));
    const total = docs.length;
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
    const offset = Math.max(0, options.offset ?? 0);
    return { docs: docs.slice(offset, offset + limit), total, limit, offset };
  }

  /** Dashboard insert: goes through the same transaction and schema validation as a mutation. */
  async insertDocument(
    tableName: string,
    document: Record<string, unknown>,
  ): Promise<{ id: string; version: number }> {
    return this.dashboardWrite(`dashboard:insert:${tableName}`, async (tx, commitTs) => {
      const id = await tx.insert(tableName, document);
      return { result: { id, version: commitTs }, version: commitTs };
    });
  }

  /** Dashboard update of a document (shallow merge). */
  async patchDocument(
    tableName: string,
    id: string,
    patch: Record<string, unknown>,
  ): Promise<{ version: number }> {
    return this.dashboardWrite(`dashboard:patch:${tableName}`, async (tx, commitTs) => {
      await tx.patch(tableName, id, patch);
      return { result: { version: commitTs }, version: commitTs };
    });
  }

  /** Dashboard delete of a document. */
  async deleteDocument(tableName: string, id: string): Promise<{ version: number }> {
    return this.dashboardWrite(`dashboard:delete:${tableName}`, async (tx, commitTs) => {
      await tx.delete(tableName, id);
      return { result: { version: commitTs }, version: commitTs };
    });
  }

  /** Dashboard clear of an entire table. */
  async clearTable(tableName: string): Promise<{ deleted: number; version: number }> {
    return this.dashboardWrite(`dashboard:clear:${tableName}`, async (tx, commitTs) => {
      const docs = await tx.scan(tableName);
      for (const doc of docs) await tx.delete(tableName, doc._id);
      return {
        result: { deleted: docs.length, version: commitTs },
        version: commitTs,
      };
    });
  }

  /** Dashboard can run internal functions for easier debugging. */
  async runDashboardFunction(
    path: string,
    args: Record<string, unknown>,
  ): Promise<{ kind: string; result: unknown; version?: number }> {
    const fn = this.registry.get(path);
    if (!fn) throw new Error(`Function "${path}" is not registered`);
    if (fn.kind === "query") {
      const result = await this.runQuery(path, args);
      return { kind: "query", result: result.result };
    }
    if (fn.kind === "mutation") {
      const result = await this.runMutation(path, args);
      return { kind: "mutation", result: result.result, version: result.version };
    }
    if (fn.kind === "action") {
      const result = await this.runAction(path, args);
      return { kind: "action", result: result.result };
    }
    throw new Error(
      `Function "${path}" is a ${fn.kind} and cannot be run from the dashboard`,
    );
  }

  /** Shared transaction logic of dashboard writes. */
  private async dashboardWrite<T>(
    logPath: string,
    fn: (
      tx: Transaction | D1AsyncTransaction,
      commitTs: number,
    ) => Promise<{ result: T; version: number }>,
  ): Promise<T> {
    const started = Date.now();
    try {
      const outcome = await this.mutex.run(async () => {
        const commitTs = this.store.nextCommitTs();
        const tx = this.createWriteTransaction(commitTs);
        const value = await fn(tx, commitTs);
        await tx.commit();
        await this.flushBackends();
        this.onCommit?.(commitTs);
        return value;
      });
      this.recordExecution({
        path: logPath,
        kind: "dashboard",
        status: "success",
        durationMs: Date.now() - started,
        version: outcome.version,
      });
      return outcome.result;
    } catch (error) {
      this.recordExecution({
        path: logPath,
        kind: "dashboard",
        status: "error",
        durationMs: Date.now() - started,
        error: messageOf(error),
      });
      throw error;
    }
  }

  /** Loads documents and internal services when D1 cold-starts. */
  async loadBackends(): Promise<void> {
    await (this.store as unknown as { load?: () => Promise<void> }).load?.();
    // The D1 store may restore dynamic tables from _vultro_tables while loading;
    // sync them into the Runtime schema.
    const storeSchema = (this.store as unknown as { schema?: SchemaInfo }).schema;
    if (storeSchema && storeSchema !== this.schema) {
      for (const table of storeSchema.tables.values()) {
        // Only sync app-level dynamic tables; component physical tables such as
        // `counter/items` belong to the child Runtime.
        if (table.name.includes("/")) continue;
        if (this.schema.tables.has(table.name)) continue;
        this.schema.tables.set(table.name, table);
        this.schema.order.push(table.name);
      }
    }
    await this.storage.load();
    await this.snapshots.load();
    await (this.scheduler as unknown as { load?: () => Promise<void> }).load?.();
    await this.crons.load?.();
    await this.usageLimits.load();
    await this.project.load();
    this.restoreExecutionLogs(await this.executionLogStore.load());
    await this.syncVectorizeAll();
    if (this.crons.load) {
      this.syncCronSpecs(this.modules);
      await this.crons.flush?.();
    }
    for (const component of this.components.values()) {
      await component.loadBackends();
    }
  }

  /** Waits for D1 document / scheduler / cron / storage / snapshot writes to finish. */
  async flushBackends(): Promise<void> {
    await this.flushStore();
    await this.storage.flush();
    await this.snapshots.flush();
    await (this.scheduler as unknown as { flush?: () => Promise<void> }).flush?.();
    await this.crons.flush?.();
    await this.usageLimits.flush();
    await this.project.flush();
    await this.executionLogStore.flush();
    for (const component of this.components.values()) {
      await component.flushBackends();
    }
  }

  /** Writes of the D1 direct store are asynchronous; wait for the batch to finish after commit. */
  private async flushStore(): Promise<void> {
    const store = this.store as unknown as { flush?: () => Promise<void> };
    if (typeof store.flush === "function") await store.flush();
  }

  /** Reads the read/write counters of a transaction and maps them to the official UsageStats. */
  private usageFromTransaction(
    tx: Transaction | D1AsyncTransaction,
  ): ExecutionUsageStats {
    const usage = tx.usageStats();
    return {
      ...emptyUsageStats(),
      databaseReadBytes: usage.readBytes,
      databaseWriteBytes: usage.writeBytes,
      databaseIoReadBytes: usage.readBytes,
      databaseIoWriteBytes: usage.writeBytes,
      databaseReadDocuments: usage.readDocuments,
      databaseWriteDocuments: usage.writeDocuments,
      textIndexQueryBytes: usage.textIndexQueryBytes,
      vectorIndexReadBytes: usage.vectorIndexReadQueryBytes,
      vectorIndexReadQueryBytes: usage.vectorIndexReadQueryBytes,
    };
  }

  /** Turns arguments into strings the dashboard can display; an encoding failure does not affect the call. */
  private argsForLog(args: Record<string, unknown>): string[] {
    try {
      return [JSON.stringify(convexToJson(args))];
    } catch {
      return [];
    }
  }

  /** Approximate byte size of the return value; cyclic or otherwise odd values fall back to 0. */
  private resultBytes(value: unknown): number {
    try {
      return JSON.stringify(convexToJson(value)).length;
    } catch {
      return 0;
    }
  }

  /** captureConsole attaches logs to the error on failure; retrieve them here. */
  private logLinesFromError(error: unknown): CapturedLogLine[] {
    return (
      (error as { __vultroLogLines?: CapturedLogLine[] } | null)?.__vultroLogLines ?? []
    );
  }

  private recordExecution(
    entry: Omit<
      ExecutionLog,
      "id" | "at" | "logLines" | "usageStats" | "caller" | "identityType"
    > &
      Partial<Pick<ExecutionLog, "logLines" | "usageStats" | "caller" | "identityType">>,
  ): void {
    const log: ExecutionLog = {
      id: this.nextLogId++,
      at: Date.now(),
      logLines: entry.logLines ?? [],
      usageStats: entry.usageStats ?? emptyUsageStats(),
      caller: entry.caller ?? "client",
      identityType: entry.identityType ?? "anonymous",
      ...entry,
    };
    this.executionLogs.push(log);
    if (this.executionLogs.length > 500) {
      this.executionLogs.splice(0, this.executionLogs.length - 500);
    }
    // Write to memory before persisting: the dashboard sees the call immediately even
    // if storage fails.
    this.executionLogStore.append(log);
    this.enqueueIntegrationLog(log);
  }

  private enqueueIntegrationLog(log: ExecutionLog): void {
    if (log.path.startsWith("_system/")) return;
    if (this.project.listIntegrations().length === 0) return;
    this.integrationQueue.push({
      id: log.id,
      at: log.at,
      path: log.path,
      kind: log.kind,
      status: log.status,
      durationMs: log.durationMs,
      error: log.error,
      args: log.args,
      logLines: log.logLines.map((line) => `${line.level} ${line.messages.join(" ")}`),
    });
    if (this.integrationQueue.length > 200) {
      this.integrationQueue.splice(0, this.integrationQueue.length - 200);
    }
    if (!this.integrationDrain) {
      this.integrationDrain = this.drainIntegrationLogs().finally(() => {
        this.integrationDrain = undefined;
      });
    }
  }

  private async drainIntegrationLogs(): Promise<void> {
    while (this.integrationQueue.length > 0) {
      const events = this.integrationQueue.splice(0, 50);
      await deliverIntegrationBatch(
        this.project.listIntegrations(),
        events,
        this.integrationFetch,
        this.deploymentUrl,
      );
    }
  }

  /** Waits for all integration deliveries (tests / graceful shutdown). */
  async flushIntegrationLogs(): Promise<void> {
    for (;;) {
      if (this.integrationDrain) {
        await this.integrationDrain;
        continue;
      }
      if (this.integrationQueue.length > 0) {
        this.integrationDrain = this.drainIntegrationLogs().finally(() => {
          this.integrationDrain = undefined;
        });
        continue;
      }
      break;
    }
  }

  // --------------------------------------------------------------------------
  // --------------------------------------------------------------------------
  // Nested calls inside a transaction
  // --------------------------------------------------------------------------

  /**
   * Calls a query from inside a mutation: reuses the same transaction, so
   * uncommitted writes are visible. The mutex is not re-acquired, avoiding deadlock.
   */
  async runQueryInTransaction(
    tx: Transaction | D1AsyncTransaction,
    path: string,
    args: Record<string, unknown>,
    _callerPath: string,
    identity?: unknown,
  ): Promise<unknown> {
    const fn = this.registry.require(path, "query");
    const decodedArgs = this.prepareArgs(fn, args);
    // A nested query's `ctx.meta.getFunctionName()` must return its own path, not
    // the caller's.
    return this.executeQueryHandler(fn, tx, decodedArgs, fn.path, identity);
  }

  /**
   * Creates a transaction view for another runtime (component / app).
   *
   * overlay and writes are shared with the caller, so component writes commit or
   * roll back together with the top-level mutation; only table name resolution
   * switches to the target runtime's scoped store.
   */
  private forkTransaction(
    tx: Transaction | D1AsyncTransaction,
    target: Runtime,
    readOnly: boolean,
  ): Transaction | D1AsyncTransaction {
    // A write transaction must copy its overlay / writes: when a child mutation fails
    // its copy is simply dropped, leaving the parent transaction and already
    // successful concurrent siblings untouched.
    const shared: TransactionSharedState = readOnly
      ? tx.shared
      : {
          overlay: new Map(tx.shared.overlay),
          writes: new Map(tx.shared.writes),
        };
    if (tx.isAsync) {
      if (!target.asyncStore) {
        throw new Error("Cannot fork an async transaction to a sync component");
      }
      return new D1AsyncTransaction(target.asyncStore, tx.commitTs, readOnly, shared);
    }
    return new Transaction(target.store, tx.commitTs, readOnly, shared);
  }

  /**
   * Reads component data while the transaction lock is already held.
   *
   * It reuses the caller's overlay / writes so "write a component, then read it"
   * sees uncommitted data; calling the public `runQuery` would deadlock on
   * re-acquiring the same lock.
   */
  private async runQueryWithSharedTransaction(
    tx: Transaction | D1AsyncTransaction,
    componentPath: string | undefined,
    rootScoped: boolean | undefined,
    path: string,
    args: Record<string, unknown>,
    identity?: unknown,
  ): Promise<unknown> {
    const target = this.resolveRuntimeTarget(componentPath, rootScoped);
    if (target === this) {
      return this.runQueryInTransaction(tx, path, args, path, identity);
    }
    const fn = target.registry.require(path, "query");
    const decodedArgs = target.prepareArgs(fn, args);
    const readTx = target.forkTransaction(tx, target, true);
    try {
      return await target.executeQueryHandler(fn, readTx, decodedArgs, fn.path, identity);
    } finally {
      tx.mergeUsage(readTx);
    }
  }

  /**
   * Runs a component mutation while the parent mutation holds the lock.
   *
   * Component writes go into the parent transaction's shared overlay / writes and
   * are committed by the parent mutation; if the parent throws, component writes
   * roll back naturally. Scheduler / storage side effects share the same effects
   * and are applied by their owner runtime after commit.
   */
  private async runMutationWithSharedTransaction(
    tx: Transaction | D1AsyncTransaction,
    componentPath: string | undefined,
    rootScoped: boolean | undefined,
    path: string,
    args: Record<string, unknown>,
    identity: unknown,
    effects: MutationEffects,
  ): Promise<unknown> {
    const target = this.resolveRuntimeTarget(componentPath, rootScoped);
    // Each child mutation has its own write copy and effects; they merge back into
    // the parent only on success and are dropped on failure. Concurrent siblings
    // therefore never clobber each other's rollback, and the parent still commits
    // atomically.
    const childTx = target.forkTransaction(tx, target, false);
    const childEffects = createEffects();
    const baseWrites = new Map(childTx.shared.writes);
    const baseOverlay = new Map(childTx.shared.overlay);
    try {
      const fn = target.registry.require(path, "mutation");
      const decodedArgs = target.prepareArgs(fn, args);
      const result = await target.executeMutationHandler(
        fn,
        childTx,
        decodedArgs,
        fn.path,
        identity,
        childEffects,
      );

      // Merge only the entries the child transaction really changed back into the
      // parent; inherited old values must not overwrite values written by concurrent
      // siblings. Entries the child explicitly deleted propagate the deletion too.
      for (const [key, value] of childTx.shared.writes) {
        if (baseWrites.get(key) !== value) tx.shared.writes.set(key, value);
      }
      for (const key of baseWrites.keys()) {
        if (!childTx.shared.writes.has(key)) tx.shared.writes.delete(key);
      }
      for (const [key, value] of childTx.shared.overlay) {
        if (baseOverlay.get(key) !== value) tx.shared.overlay.set(key, value);
      }
      for (const key of baseOverlay.keys()) {
        if (!childTx.shared.overlay.has(key)) tx.shared.overlay.delete(key);
      }
      effects.schedules.push(...childEffects.schedules);
      effects.cancels.push(...childEffects.cancels);
      effects.storageDeletes.push(...childEffects.storageDeletes);
      for (const runtime of childEffects.vectorizeRuntimes) {
        effects.vectorizeRuntimes.add(runtime);
      }
      // A component may configure its own Vectorize index; it has to sync after commit
      // and cannot rely solely on the top-level runtime's configuration.
      if (target.vectorizeIndex) effects.vectorizeRuntimes.add(target);
      return result;
    } finally {
      // Even when the child mutation throws, reads and writes that happened before
      // the failure must still count in the execution log.
      tx.mergeUsage(childTx);
    }
  }

  /**
   * Calls a mutation from inside a mutation: shares the transaction and commits together.
   */
  async runMutationInTransaction(
    tx: Transaction | D1AsyncTransaction,
    path: string,
    args: Record<string, unknown>,
    _callerPath: string,
    identity?: unknown,
    effects: MutationEffects = createEffects(),
  ): Promise<unknown> {
    const fn = this.registry.require(path, "mutation");
    const decodedArgs = this.prepareArgs(fn, args);
    return this.executeMutationHandler(fn, tx, decodedArgs, fn.path, identity, effects);
  }

  // --------------------------------------------------------------------------
  // --------------------------------------------------------------------------
  // Executor details
  // --------------------------------------------------------------------------

  /** Creates a read-only transaction; D1 mode returns a fully asynchronous transaction. */
  private createReadTransaction(
    commitTs = this.store.commitTs,
  ): Transaction | D1AsyncTransaction {
    return this.asyncStore
      ? new D1AsyncTransaction(this.asyncStore, commitTs, true)
      : new Transaction(this.store, commitTs, true);
  }

  /** Creates a write transaction; D1 mode returns a fully asynchronous transaction. */
  private createWriteTransaction(commitTs: number): Transaction | D1AsyncTransaction {
    return this.asyncStore
      ? new D1AsyncTransaction(this.asyncStore, commitTs, false)
      : new Transaction(this.store, commitTs, false);
  }

  private async executeQueryHandler(
    fn: RegisteredFunction,
    tx: Transaction | D1AsyncTransaction,
    args: Record<string, unknown>,
    callerPath: string,
    identity?: unknown,
  ): Promise<unknown> {
    const ctx = this.createQueryContext(tx, callerPath, identity);
    const result = normalizeResult(
      await withHandleNamespace(this.namespace, () =>
        fn.handler(ctx as never, args as never),
      ),
    );
    this.assertNotQueryBuilder(result);
    this.validateReturn(fn, result);
    return result;
  }

  private async executeMutationHandler(
    fn: RegisteredFunction,
    tx: Transaction | D1AsyncTransaction,
    args: Record<string, unknown>,
    callerPath: string,
    identity?: unknown,
    effects: MutationEffects = createEffects(),
  ): Promise<unknown> {
    const ctx = this.createMutationContext(tx, callerPath, identity, effects);
    const result = normalizeResult(
      await withHandleNamespace(this.namespace, () =>
        fn.handler(ctx as never, args as never),
      ),
    );
    this.assertNotQueryBuilder(result);
    this.validateReturn(fn, result);
    return result;
  }

  /** Used by `v.id(tableName)` validation: resolves a table name to a stable table number. */
  private get validationContext() {
    return {
      tableNumber: (tableName: string) => this.store.findTable(tableName)?.number,
    };
  }

  private prepareArgs(
    fn: RegisteredFunction,
    args: Record<string, unknown> | undefined,
  ): Record<string, unknown> {
    const value = args ?? {};
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error(`Function "${fn.path}" expects an object of arguments`);
    }
    validateValue(
      fn.argsValidator,
      value,
      `${fn.path} arguments`,
      this.validationContext,
    );
    return value;
  }

  private validateReturn(fn: RegisteredFunction, result: unknown): void {
    if (!fn.returnsValidator) return;
    // `v.any()` is the most common return type; skip it to avoid pointless traversal.
    if (isValidator(fn.returnsValidator) && fn.returnsValidator.kind === "any") {
      return;
    }
    validateValue(
      fn.returnsValidator,
      result,
      `${fn.path} return value`,
      this.validationContext,
    );
  }

  private assertNotQueryBuilder(result: unknown): void {
    if (result instanceof QueryBuilder) {
      throw new Error(
        "Function returned a Query object. Call `.collect()`, `.take(n)`, `.first()`, or `.unique()` before returning.",
      );
    }
  }

  private assertPublic(fn: RegisteredFunction, allowSystem = false): void {
    if (fn.isPublic) return;
    if (allowSystem && fn.isSystem) return;
    throw new Error(
      `Function "${fn.path}" is internal and cannot be called from the public API`,
    );
  }

  // --------------------------------------------------------------------------
  // --------------------------------------------------------------------------
  // Context construction
  // --------------------------------------------------------------------------

  /**
   * The query context.
   *
   * A query can only read storage metadata / URLs; the scheduler is unavailable so a
   * read-only function can never produce side effects.
   */
  private createQueryContext(
    tx: Transaction | D1AsyncTransaction,
    callerPath: string,
    identity?: unknown,
  ) {
    return {
      db: this.createDatabaseReader(tx),
      auth: this.createAuthContext(identity),
      runQuery: async (reference: unknown, args?: Record<string, unknown>) => {
        const resolved = resolveFunctionReference(reference);
        if (resolved.componentPath || resolved.rootScoped) {
          return this.runQueryWithSharedTransaction(
            tx,
            resolved.componentPath,
            resolved.rootScoped,
            resolved.path,
            args ?? {},
            identity,
          );
        }
        return this.runQueryInTransaction(
          tx,
          resolved.path,
          args ?? {},
          callerPath,
          identity,
        );
      },
      // Convex query contexts have no runMutation; throw explicitly so users notice early.
      runMutation: () => {
        throw new Error("Mutations cannot be called from a query");
      },
      meta: {
        getFunctionName: () => callerPath,
        // Official components (workflow's workflowMutation) read the current function
        // name through it.
        getFunctionMetadata: async () => ({ name: callerPath }),
        // batch-worker uses it to snapshot the queue batch timestamp.
        getSnapshotTs: () => BigInt(tx.commitTs) * 1_000_000n,
        getTransactionMetrics: async () => emptyTransactionMetrics(),
      },
      storage: this.createStorageContext("read"),
      scheduler: this.createQueryScheduler(),
      vectorSearch: (
        tableName: string,
        indexName: string,
        options: {
          vector: number[];
          limit?: number;
          filter?: (builder: FilterBuilder) => Expression | boolean;
        },
      ) => this.vectorSearch(tx, tableName, indexName, options),
    };
  }

  /**
   * The mutation context.
   *
   * schedule / cancel are collected into `effects` and persisted after the
   * transaction commits; storage writes take effect immediately (file storage is
   * independent of the document transaction, close to Convex semantics).
   */
  private createMutationContext(
    tx: Transaction | D1AsyncTransaction,
    callerPath: string,
    identity?: unknown,
    effects: MutationEffects = createEffects(),
  ) {
    return {
      db: this.createDatabaseWriter(tx),
      auth: this.createAuthContext(identity),
      runQuery: async (reference: unknown, args?: Record<string, unknown>) => {
        const resolved = resolveFunctionReference(reference);
        if (resolved.componentPath || resolved.rootScoped) {
          return this.runQueryWithSharedTransaction(
            tx,
            resolved.componentPath,
            resolved.rootScoped,
            resolved.path,
            args ?? {},
            identity,
          );
        }
        return this.runQueryInTransaction(
          tx,
          resolved.path,
          args ?? {},
          callerPath,
          identity,
        );
      },
      runMutation: async (reference: unknown, args?: Record<string, unknown>) => {
        const resolved = resolveFunctionReference(reference);
        // Every nested mutation goes through a child transaction copy; writes and side
        // effects merge only on success.
        return this.runMutationWithSharedTransaction(
          tx,
          resolved.componentPath,
          resolved.rootScoped,
          resolved.path,
          args ?? {},
          identity,
          effects,
        );
      },
      meta: {
        getFunctionName: () => callerPath,
        getFunctionMetadata: async () => ({ name: callerPath }),
        getSnapshotTs: () => BigInt(tx.commitTs) * 1_000_000n,
        getTransactionMetrics: async () => emptyTransactionMetrics(),
      },
      // Pass effects so `ctx.storage.delete` is deferred until after the transaction commits.
      storage: this.createStorageContext("write", effects),
      scheduler: this.createMutationScheduler(effects),
      vectorSearch: (
        tableName: string,
        indexName: string,
        options: {
          vector: number[];
          limit?: number;
          filter?: (builder: FilterBuilder) => Expression | boolean;
        },
      ) => this.vectorSearch(tx, tableName, indexName, options),
    };
  }

  /** The action context: no transaction, storage / scheduler take effect directly. */
  private createActionContext(
    path: string,
    _args: Record<string, unknown>,
    identity?: unknown,
  ) {
    return {
      // An action cannot touch the database directly; it only reaches it through
      // runQuery / runMutation.
      auth: this.createAuthContext(identity),
      runQuery: async (reference: unknown, args?: Record<string, unknown>) => {
        const resolved = resolveFunctionReference(reference);
        return (
          await this.runQuery(resolved.path, args ?? {}, {
            identity,
            componentPath: resolved.componentPath,
            rootScoped: resolved.rootScoped,
          })
        ).result;
      },
      runMutation: async (reference: unknown, args?: Record<string, unknown>) => {
        const resolved = resolveFunctionReference(reference);
        return (
          await this.runMutation(resolved.path, args ?? {}, {
            identity,
            componentPath: resolved.componentPath,
            rootScoped: resolved.rootScoped,
          })
        ).result;
      },
      runAction: async (reference: unknown, args?: Record<string, unknown>) => {
        const resolved = resolveFunctionReference(reference);
        return (
          await this.runAction(resolved.path, args ?? {}, {
            identity,
            componentPath: resolved.componentPath,
            rootScoped: resolved.rootScoped,
          })
        ).result;
      },
      meta: {
        getFunctionName: () => path,
        getFunctionMetadata: async () => ({ name: path }),
        getSnapshotTs: () => BigInt(Date.now()) * 1_000_000n,
        getTransactionMetrics: async () => emptyTransactionMetrics(),
      },
      storage: this.createStorageContext("write"),
      scheduler: this.createActionScheduler(),
      // Convex's vectorSearch lives on ActionCtx; each call creates one read-only snapshot.
      vectorSearch: (
        tableName: string,
        indexName: string,
        options: {
          vector: number[];
          limit?: number;
          filter?: (builder: FilterBuilder) => Expression | boolean;
        },
      ) => this.vectorSearch(this.createReadTransaction(), tableName, indexName, options),
    };
  }

  /**
   * `ctx.storage` adapter.
   *
   * `mode = "read"` is used by queries: only getUrl / getMetadata are allowed and
   * every other method throws.
   */
  private createStorageContext(mode: "read" | "write", effects?: MutationEffects) {
    const writable = mode === "write";
    const deny = () => {
      throw new Error("ctx.storage writes are not allowed in queries");
    };
    const remote = this.remoteStorage;
    return {
      /** Reads file contents; returns null when missing. Returns a Blob, as Convex does. */
      get: async (storageId: string) => {
        const bytes = remote
          ? await remote.get(storageId)
          : await this.storage.get(storageId);
        if (!bytes) return null;
        const metadata = remote
          ? await remote.getMetadata(storageId)
          : this.storage.getMetadata(storageId);
        return new Blob([bytes as BlobPart], {
          ...(metadata?.contentType ? { type: metadata.contentType } : {}),
        });
      },
      getUrl: async (storageId: string) =>
        remote ? remote.getUrl(storageId) : this.storage.getUrl(storageId),
      getMetadata: async (storageId: string) =>
        remote ? remote.getMetadata(storageId) : this.storage.getMetadata(storageId),
      generateUploadUrl: writable
        ? async () =>
            remote ? remote.generateUploadUrl() : this.storage.generateUploadUrl()
        : () => deny(),
      delete: writable
        ? async (storageId: string) => {
            // Inside a mutation (with effects) defer the delete until after commit, so a
            // rollback cannot leave metadata whose bytes are already gone; actions have no
            // transaction and delete right away.
            if (effects) {
              effects.storageDeletes.push({ id: storageId, runtime: this });
              return;
            }
            if (remote) await remote.delete(storageId);
            else await this.storage.delete(storageId);
          }
        : () => deny(),
      store: writable
        ? async (
            blob: Blob | ArrayBuffer | Uint8Array,
            options?: { contentType?: string },
          ) =>
            remote
              ? remote.store(
                  blob instanceof Blob
                    ? new Uint8Array(await blob.arrayBuffer())
                    : blob instanceof ArrayBuffer
                      ? new Uint8Array(blob)
                      : blob,
                  options,
                )
              : this.storage.store(blob, options)
        : () => deny(),
    };
  }

  /** Scheduling is forbidden in queries. */
  private createQueryScheduler() {
    const fail = () => {
      throw new Error("ctx.scheduler is not available in queries");
    };
    return { runAfter: fail, runAt: fail, cancel: fail };
  }

  /**
   * The mutation scheduler: collects jobs into the transaction side effects and
   * persists them after commit.
   *
   * `runAfter` / `runAt` validate the function kind and arguments immediately, so a
   * mistake surfaces during the mutation instead of failing at some future run.
   */
  private createMutationScheduler(effects: MutationEffects) {
    return {
      runAfter: async (
        delayMs: number,
        reference: unknown,
        args?: Record<string, unknown>,
      ) => {
        if (!Number.isFinite(delayMs) || delayMs < 0) {
          throw new Error(
            "scheduler.runAfter expects a non-negative delay in milliseconds",
          );
        }
        const job = this.buildScheduledJob(reference, args, Date.now() + delayMs);
        // The isolated-mode remote scheduler must also persist after the transaction
        // commits; otherwise a rolled-back outer mutation leaves a "document gone but
        // job still there" state.
        effects.schedules.push({ job, runtime: this });
        return job.id;
      },
      runAt: async (
        timestamp: number,
        reference: unknown,
        args?: Record<string, unknown>,
      ) => {
        if (!Number.isFinite(timestamp)) {
          throw new Error("scheduler.runAt expects a Unix timestamp in milliseconds");
        }
        const job = this.buildScheduledJob(reference, args, timestamp);
        effects.schedules.push({ job, runtime: this });
        return job.id;
      },
      cancel: async (id: string) => {
        effects.cancels.push({ id, runtime: this });
      },
    };
  }

  /** The action scheduler: no transaction, persist directly and set the alarm. */
  private createActionScheduler() {
    const remote = this.remoteScheduler;
    return {
      runAfter: async (
        delayMs: number,
        reference: unknown,
        args?: Record<string, unknown>,
      ) => {
        if (!Number.isFinite(delayMs) || delayMs < 0) {
          throw new Error(
            "scheduler.runAfter expects a non-negative delay in milliseconds",
          );
        }
        if (remote) {
          const job = this.buildScheduledJob(reference, args, Date.now() + delayMs);
          return remote.runAt(job.runAt, job.path, job.args, job.kind);
        }
        const id = this.insertScheduledJob(reference, args, Date.now() + delayMs);
        await this.flushBackends();
        return id;
      },
      runAt: async (
        timestamp: number,
        reference: unknown,
        args?: Record<string, unknown>,
      ) => {
        if (!Number.isFinite(timestamp)) {
          throw new Error("scheduler.runAt expects a Unix timestamp in milliseconds");
        }
        if (remote) {
          const job = this.buildScheduledJob(reference, args, timestamp);
          return remote.runAt(job.runAt, job.path, job.args, job.kind);
        }
        const id = this.insertScheduledJob(reference, args, timestamp);
        await this.flushBackends();
        return id;
      },
      cancel: async (id: string) => {
        if (remote) return remote.cancel(id);
        this.scheduler.cancel(id);
        await this.flushBackends();
      },
    };
  }

  /** Validates the scheduled function and builds the job to persist. */
  private buildScheduledJob(
    reference: unknown,
    args: Record<string, unknown> | undefined,
    runAt: number,
  ): ScheduledJob {
    const resolved = resolveFunctionReference(reference);
    let target: Runtime = this;
    let storedPath = resolved.path;
    if (resolved.componentPath || resolved.rootScoped) {
      // Component functions / handles: always store an absolute handle and resolve it
      // from the root at execution time.
      const absoluteComponent = resolved.rootScoped
        ? (resolved.componentPath ?? "")
        : [this.namespace, resolved.componentPath].filter(Boolean).join(".");
      target = this.root.resolveRuntimeTarget(absoluteComponent || undefined, true);
      storedPath = `vultro://${absoluteComponent}/${resolved.path}`;
    }
    const fn = target.registry.get(resolved.path);
    if (!fn) {
      throw new Error(`Function "${resolved.path}" is not registered`);
    }
    if (fn.kind !== "mutation" && fn.kind !== "action") {
      throw new Error(
        `Cannot schedule a ${fn.kind}: only mutations and actions can be scheduled`,
      );
    }
    const decodedArgs = args ?? {};
    target.prepareArgs(fn, decodedArgs);
    return this.scheduler.create(storedPath, decodedArgs, runAt, fn.kind);
  }

  /** Path-based scheduling entry used by the isolated data service. */
  async cancelRemoteJob(id: string): Promise<void> {
    this.scheduler.cancel(id);
    await this.flushBackends();
  }

  async scheduleRemoteJob(
    path: string,
    args: Record<string, unknown> | undefined,
    runAt: number,
    kind?: "mutation" | "action",
    id?: string,
  ): Promise<string> {
    const resolved = resolveFunctionReference(path);
    let target: Runtime = this;
    let storedPath = resolved.path;
    if (resolved.componentPath || resolved.rootScoped) {
      const absoluteComponent = resolved.rootScoped
        ? (resolved.componentPath ?? "")
        : [this.namespace, resolved.componentPath].filter(Boolean).join(".");
      target = this.root.resolveRuntimeTarget(absoluteComponent || undefined, true);
      storedPath = `vultro://${absoluteComponent}/${resolved.path}`;
    }
    const fn = target.registry.get(resolved.path);
    if (!fn) throw new Error(`Function "${resolved.path}" is not registered`);
    if (kind && fn.kind !== kind) {
      throw new Error(
        `Scheduled function "${resolved.path}" is a ${fn.kind}, expected ${kind}`,
      );
    }
    if (fn.kind !== "mutation" && fn.kind !== "action") {
      throw new Error(
        `Cannot schedule a ${fn.kind}: only mutations and actions can be scheduled`,
      );
    }
    const decodedArgs = target.prepareArgs(fn, args ?? {});
    const job = this.scheduler.create(storedPath, decodedArgs, runAt, fn.kind, id);
    this.scheduler.insert(job);
    this.onSchedule?.(job.runAt);
    await this.flushBackends();
    return job.id;
  }

  private insertScheduledJob(
    reference: unknown,
    args: Record<string, unknown> | undefined,
    runAt: number,
  ): string {
    const job = this.buildScheduledJob(reference, args, runAt);
    this.scheduler.insert(job);
    this.onSchedule?.(job.runAt);
    return job.id;
  }

  /** Applies scheduler side effects after a mutation commits. */
  private async applyEffects(effects: MutationEffects): Promise<void> {
    // File byte deletion goes first: it is independent of the transaction and a
    // failure must not block schedule / cancel.
    for (const effect of effects.storageDeletes) {
      try {
        if (effect.runtime.remoteStorage) {
          await effect.runtime.remoteStorage.delete(effect.id);
        } else {
          await effect.runtime.storage.delete(effect.id);
        }
      } catch (error) {
        // The transaction already committed; failing to delete bytes only leaves orphan
        // files and never affects visible data.
        effect.runtime.recordExecution({
          path: "storage:delete",
          kind: "dashboard",
          status: "error",
          durationMs: 0,
          error: messageOf(error),
        });
      }
    }

    // Aggregate the earliest time per onSchedule callback: when the app and components
    // share one deployment alarm, a later time must not overwrite an earlier job.
    const earliestByCallback = new Map<(runAt: number) => void, number>();
    for (const effect of effects.schedules) {
      try {
        if (effect.runtime.remoteScheduler) {
          try {
            await effect.runtime.remoteScheduler.runAt(
              effect.job.runAt,
              effect.job.path,
              effect.job.args,
              effect.job.kind,
              effect.job.id,
            );
          } catch (error) {
            // The document transaction has committed; keep the stable job id and retry
            // the remote scheduler later.
            this.remoteScheduleRetries.push({
              runtime: effect.runtime,
              job: effect.job,
            });
            throw error;
          }
        } else {
          effect.runtime.scheduler.insert(effect.job);
        }
        const callback = effect.runtime.onSchedule;
        if (callback) {
          const previous = earliestByCallback.get(callback);
          earliestByCallback.set(
            callback,
            previous === undefined
              ? effect.job.runAt
              : Math.min(previous, effect.job.runAt),
          );
        }
        await effect.runtime.flushBackends();
      } catch (error) {
        // The transaction has committed; only log the error, the mutation cannot be
        // marked as failed.
        effect.runtime.recordExecution({
          path: `scheduler:${effect.job.path}`,
          kind: "dashboard",
          status: "error",
          durationMs: 0,
          error: messageOf(error),
        });
      }
    }

    // Insert before cancel: "schedule then cancel" in the same mutation is valid usage,
    // and the reverse order would leave cancel unable to find the job just created.
    for (const effect of effects.cancels) {
      try {
        if (effect.runtime.remoteScheduler) {
          await effect.runtime.remoteScheduler.cancel(effect.id);
          // If the job is still in the failed-retry queue, keep the cancellation so a
          // retry does not resurrect it.
          if (this.remoteScheduleRetries.some((entry) => entry.job.id === effect.id)) {
            this.remoteScheduleCancellations.add(effect.id);
          }
        } else {
          effect.runtime.scheduler.cancel(effect.id);
        }
        await effect.runtime.flushBackends();
      } catch (error) {
        effect.runtime.recordExecution({
          path: `scheduler:cancel:${effect.id}`,
          kind: "dashboard",
          status: "error",
          durationMs: 0,
          error: messageOf(error),
        });
      }
    }

    // Each onSchedule callback is set once, with the earliest time.
    for (const [callback, runAt] of earliestByCallback) {
      try {
        callback(runAt);
      } catch (error) {
        // The job is already persisted; a failing alarm must not mark the committed
        // mutation as failed.
        this.recordExecution({
          path: "scheduler:onSchedule",
          kind: "dashboard",
          status: "error",
          durationMs: 0,
          error: messageOf(error),
        });
      }
    }

    await this.retryRemoteSchedules();
  }

  /**
   * Retries remote scheduler calls that failed after commit.
   *
   * The same stable job id is used and the server-side insert is idempotent, so even
   * if the first RPC actually succeeded but its response was lost, a retry never
   * creates a duplicate job.
   */
  private async retryRemoteSchedules(): Promise<void> {
    if (this.remoteScheduleRetries.length === 0) return;
    const pending = this.remoteScheduleRetries;
    this.remoteScheduleRetries = [];
    for (const entry of pending) {
      if (this.remoteScheduleCancellations.delete(entry.job.id)) continue;
      const remote = entry.runtime.remoteScheduler;
      if (!remote) continue;
      try {
        await remote.runAt(
          entry.job.runAt,
          entry.job.path,
          entry.job.args,
          entry.job.kind,
          entry.job.id,
        );
      } catch {
        this.remoteScheduleRetries.push(entry);
      }
    }
  }

  // --------------------------------------------------------------------------
  // HTTP actions (convex/http.ts)
  // --------------------------------------------------------------------------

  /**
   * Looks up an HTTP action.
   *
   * In a single Worker deployment the SPA / API already own the root path, so custom
   * HTTP routes support two access styles:
   * - matched directly when the route itself can reach the Worker (a standalone site
   *   worker, for example);
   * - reached through `/_http<path>` in single-Worker apps such as play.
   */
  lookupHttpAction(pathname: string, method: string): HttpActionMatch | null {
    if (this.httpRouters.length === 0) return null;
    const candidates: Array<{ lookupPath: string; requestPath: string }> = [
      { lookupPath: pathname, requestPath: pathname },
    ];
    if (pathname.startsWith("/_http/")) {
      candidates.push({
        lookupPath: pathname.slice("/_http".length),
        requestPath: pathname.slice("/_http".length),
      });
    } else if (pathname === "/_http") {
      candidates.push({ lookupPath: "/", requestPath: "/" });
    }

    for (const candidate of candidates) {
      for (const router of this.httpRouters) {
        try {
          const match = router.lookup(candidate.lookupPath, method);
          if (!match) continue;
          return {
            handler: match[0],
            method: match[1],
            routePath: match[2],
            requestPath: candidate.requestPath,
          };
        } catch {
          // One router failing to parse does not affect the others.
        }
      }
    }
    return null;
  }

  /** Runs one HTTP action and normalizes its return value into a Response. */
  async runHttpAction(match: HttpActionMatch, request: Request): Promise<Response> {
    const started = Date.now();
    const url = new URL(request.url);
    const target =
      match.requestPath === url.pathname
        ? request
        : new Request(new URL(match.requestPath + url.search, url.origin), request);
    const handler = match.handler as
      | { handler?: (ctx: unknown, request: Request) => Response | Promise<Response> }
      | ((ctx: unknown, request: Request) => Response | Promise<Response>);
    const fn = typeof handler === "function" ? handler : handler.handler;
    if (typeof fn !== "function") {
      throw new Error(`HTTP route ${match.routePath} has no handler`);
    }

    try {
      const ctx = this.createActionContext(`http:${match.routePath}`, {});
      const response = await fn(ctx, target);
      if (!(response instanceof Response)) {
        throw new Error(`HTTP route ${match.routePath} must return a Response`);
      }
      this.recordExecution({
        path: `http:${match.routePath}`,
        kind: "action",
        status: "success",
        durationMs: Date.now() - started,
      });
      // HEAD reuses the GET handler but drops the response body per HTTP semantics.
      if (request.method === "HEAD") {
        return new Response(null, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      }
      return response;
    } catch (error) {
      this.recordExecution({
        path: `http:${match.routePath}`,
        kind: "action",
        status: "error",
        durationMs: Date.now() - started,
        error: messageOf(error),
      });
      throw error;
    }
  }

  /** Dashboard / diagnostics: lists all HTTP routes. */
  listHttpRoutes(): Array<{ path: string; method: string }> {
    return this.httpRouters.flatMap((router) =>
      router.getRoutes().map(([path, method]) => ({ path, method })),
    );
  }

  // --------------------------------------------------------------------------
  // --------------------------------------------------------------------------
  // Scheduled job execution
  // --------------------------------------------------------------------------

  /** Time of the next pending job (jobs / crons / components), used by the DO to restore its alarm. */
  nextScheduledRun(): number | null {
    const values: number[] = [];
    const jobAt = this.scheduler.nextPendingAt();
    const cronAt = this.crons.nextRun();
    if (jobAt !== null) values.push(jobAt);
    if (cronAt !== null) values.push(cronAt);
    for (const component of this.components.values()) {
      const childAt = component.nextScheduledRun();
      if (childAt !== null) values.push(childAt);
    }
    return values.length > 0 ? Math.min(...values) : null;
  }

  /** Dashboard scheduled job list. */
  listScheduledJobs(
    options: Parameters<SchedulerService["list"]>[0] = {},
  ): ReturnType<SchedulerService["list"]> {
    return this.scheduler.list(options);
  }

  /** Dashboard cron list. */
  listCrons(): CronJob[] {
    return this.crons.list();
  }

  /**
   * Aggregates scheduled jobs of the app and all components.
   *
   * Component jobs carry a `component` field, which the dashboard and the system UDFs
   * use for display / filtering.
   */
  listAllScheduledJobs(options: Parameters<SchedulerService["list"]>[0] = {}): {
    jobs: Array<ReturnType<SchedulerService["get"]> & { component?: string }>;
    total: number;
    limit: number;
    offset: number;
  } {
    const collect = (
      runtime: Runtime,
      component?: string,
    ): Array<NonNullable<ReturnType<SchedulerService["get"]>> & { component?: string }> =>
      runtime.scheduler
        .list({ ...options, limit: 200, offset: 0 })
        .jobs.map((job) => ({ ...job, ...(component ? { component } : {}) }));

    const all = collect(this);
    const walk = (owner: Runtime, prefix: string): void => {
      for (const [name, component] of owner.components) {
        const path = prefix ? `${prefix}.${name}` : name;
        all.push(...collect(component, path));
        walk(component, path);
      }
    };
    walk(this, "");
    all.sort((a, b) => b.runAt - a.runAt || b.createdAt - a.createdAt);
    const total = all.length;
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
    const offset = Math.max(0, options.offset ?? 0);
    return { jobs: all.slice(offset, offset + limit), total, limit, offset };
  }

  /** Finds the Runtime (app or component) that owns a job id. */
  private findScheduledJobRuntime(id: string): Runtime | undefined {
    if (this.scheduler.get(id)) return this;
    for (const component of this.components.values()) {
      const found = component.findScheduledJobRuntime(id);
      if (found) return found;
    }
    return undefined;
  }

  /** Cancels a job (routed to the component automatically). */
  async cancelScheduledJob(id: string): Promise<boolean> {
    const target = this.findScheduledJobRuntime(id);
    if (!target) return false;
    const cancelled = target.scheduler.cancel(id);
    await target.flushBackends();
    return cancelled;
  }

  /** Removes a job (routed to the component automatically). */
  async removeScheduledJob(id: string): Promise<boolean> {
    const target = this.findScheduledJobRuntime(id);
    if (!target) return false;
    const removed = target.scheduler.remove(id);
    await target.flushBackends();
    return removed;
  }

  /**
   * Runs every due job.
   *
   * The Durable Object `alarm()` and tests both call this entry point. It returns the
   * number of executed jobs and the next due time so callers can re-arm the alarm.
   */
  async runDueScheduledJobs(
    now = Date.now(),
    limit = 10,
  ): Promise<{ executed: number; executedCrons: number; nextRunAt: number | null }> {
    return this.schedulerMutex.run(async () => {
      let executed = 0;
      let executedCrons = 0;

      const dueJobs = this.scheduler.listDue(now, limit);
      for (const job of dueJobs) {
        if (!this.scheduler.claim(job.id, Date.now())) continue;
        try {
          await this.executeScheduledJob(job);
          this.scheduler.finish(job.id, "success");
        } catch (error) {
          this.scheduler.finish(job.id, "error", messageOf(error));
        }
        executed += 1;
      }

      // Components have their own scheduler namespace; run their due jobs one by one.
      for (const component of this.components.values()) {
        const child = await component.runDueScheduledJobs(now, limit);
        executed += child.executed;
        executedCrons += child.executedCrons;
      }

      const dueCrons = this.crons.listDue(now, limit);
      for (const cron of dueCrons) {
        try {
          await this.executeCronJob(cron);
          this.crons.finish(cron, Date.now());
        } catch (error) {
          this.crons.finish(cron, Date.now(), messageOf(error));
        }
        executedCrons += 1;
      }

      await this.flushBackends();
      const nextRunAt = this.nextScheduledRun();
      if (nextRunAt !== null) this.onSchedule?.(nextRunAt);
      return { executed, executedCrons, nextRunAt };
    });
  }

  private async executeCronJob(job: CronJob): Promise<unknown> {
    const fn = this.registry.get(job.path);
    if (!fn) throw new Error(`Cron function "${job.path}" is not registered`);
    if (fn.kind === "mutation") {
      return (await this.runMutation(job.path, job.args)).result;
    }
    if (fn.kind === "action") {
      return (await this.runAction(job.path, job.args)).result;
    }
    throw new Error(`Cron function "${job.path}" is a ${fn.kind}, not a mutation/action`);
  }

  /** The dashboard's "run now" for a pending job. */
  async runScheduledJobNow(id: string): Promise<ScheduledJob> {
    const target = this.findScheduledJobRuntime(id);
    if (!target) throw new Error(`Scheduled job "${id}" not found`);
    const job = target.scheduler.get(id);
    if (!job) throw new Error(`Scheduled job "${id}" not found`);
    if (job.state !== "pending") {
      throw new Error(`Scheduled job "${id}" is ${job.state}, not pending`);
    }
    if (!target.scheduler.claim(id, Date.now())) {
      throw new Error(`Scheduled job "${id}" could not be claimed`);
    }
    try {
      await target.executeScheduledJob(job);
      target.scheduler.finish(id, "success");
    } catch (error) {
      target.scheduler.finish(id, "error", messageOf(error));
      throw error;
    } finally {
      await target.flushBackends();
    }
    return target.scheduler.get(id) ?? job;
  }

  private async executeScheduledJob(job: ScheduledJob): Promise<unknown> {
    const resolved = resolveFunctionReference(job.path);
    if (resolved.rootScoped || resolved.componentPath) {
      const target = this.resolveRuntimeTarget(
        resolved.componentPath,
        resolved.rootScoped,
      );
      const fn = target.registry.get(resolved.path);
      if (!fn) {
        throw new Error(`Function "${resolved.path}" is not registered`);
      }
      if (fn.kind === "mutation") {
        return (
          await this.runMutation(resolved.path, job.args, {
            componentPath: resolved.componentPath,
            rootScoped: resolved.rootScoped,
          })
        ).result;
      }
      if (fn.kind === "action") {
        return (
          await this.runAction(resolved.path, job.args, {
            componentPath: resolved.componentPath,
            rootScoped: resolved.rootScoped,
          })
        ).result;
      }
      throw new Error(
        `Scheduled function "${resolved.path}" is a ${fn.kind}, not a mutation/action`,
      );
    }

    const fn = this.registry.get(job.path);
    if (!fn) throw new Error(`Function "${job.path}" is not registered`);
    if (fn.kind === "mutation") {
      return (await this.runMutation(job.path, job.args)).result;
    }
    if (fn.kind === "action") {
      return (await this.runAction(job.path, job.args)).result;
    }
    throw new Error(
      `Scheduled function "${job.path}" is a ${fn.kind}, not a mutation/action`,
    );
  }

  /** Stable prefix of a vector index in external Vectorize. */
  private vectorizeKey(table: TableInfo, index: VectorIndexInfo): string {
    return `${table.name}/${index.name}`;
  }

  /** Vectorize vector ID: table / index / document ID, so different indexes never overwrite each other. */
  private vectorizeId(table: TableInfo, index: VectorIndexInfo, docId: string): string {
    return `${this.vectorizeKey(table, index)}:${docId}`;
  }

  /** Restores the document ID from Vectorize metadata. */
  private vectorizeDocId(
    table: TableInfo,
    index: VectorIndexInfo,
    id: string,
  ): string | null {
    const prefix = `${this.vectorizeKey(table, index)}:`;
    return id.startsWith(prefix) ? id.slice(prefix.length) : null;
  }

  /** Simple filterFields values that can be written into Vectorize metadata. */
  private vectorizeMetadata(
    table: TableInfo,
    index: VectorIndexInfo,
    doc: Doc,
  ): Record<string, string | number | boolean> {
    const metadata: Record<string, string | number | boolean> = {
      vultroIndex: this.vectorizeKey(table, index),
    };
    for (const field of index.filterFields) {
      const value = doc[field];
      if (
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean"
      ) {
        metadata[field] = value;
      }
    }
    return metadata;
  }

  /**
   * Translates a `q.eq(...)` expression into a Vectorize metadata filter.
   *
   * Only eq and and are supported for now; or/not/range comparisons return null and
   * the caller falls back to the local vector index, keeping semantics correct
   * instead of silently dropping filter conditions.
   */
  private vectorizeFilter(
    expression: Expression | undefined,
  ): Record<string, unknown> | null {
    if (!expression) return {};
    if (expression.kind === "op") {
      if (
        expression.op !== "eq" ||
        expression.left.kind !== "field" ||
        expression.right.kind !== "value"
      ) {
        return null;
      }
      return { [expression.left.path]: { $eq: expression.right.value } };
    }
    if (expression.kind === "and") {
      const merged: Record<string, unknown> = {};
      for (const child of expression.expressions) {
        const filter = this.vectorizeFilter(child);
        if (!filter) return null;
        Object.assign(merged, filter);
      }
      return merged;
    }
    return null;
  }

  /** Syncs mutation writes to external Vectorize; failures are only logged and never block the business transaction. */
  private queueVectorizeWrites(writes: PendingWrite[]): void {
    if (!this.vectorizeIndex || writes.length === 0) return;
    const upserts: Array<{
      id: string;
      values: number[];
      metadata: Record<string, string | number | boolean>;
      namespace?: string;
    }> = [];
    const deletes: string[] = [];
    for (const write of writes) {
      const table = this.store.getTableByNumber(write.tableNumber);
      if (!table) continue;
      for (const index of table.vectorIndexes?.values() ?? []) {
        deletes.push(this.vectorizeId(table, index, write.id));
        if (write.kind !== "put") continue;
        const vector = documentVector(index, write.doc);
        if (!vector) continue;
        upserts.push({
          id: this.vectorizeId(table, index, write.id),
          values: vector,
          metadata: this.vectorizeMetadata(table, index, write.doc),
          namespace: this.vectorizeNamespace,
        });
      }
    }
    if (upserts.length === 0 && deletes.length === 0) return;
    const index = this.vectorizeIndex;
    this.vectorizePending = this.vectorizePending.then(async () => {
      try {
        if (deletes.length > 0) await index.deleteByIds(deletes);
        for (let i = 0; i < upserts.length; i += 100) {
          await index.upsert(upserts.slice(i, i + 100));
        }
      } catch (error) {
        console.error("[vultro] Vectorize write failed:", error);
      }
    });
  }

  /**
   * Fully syncs existing documents to Vectorize at startup.
   *
   * This is the first fill / repair path of the external index; afterwards each
   * mutation only upserts / deletes incrementally. Repeated upserts are idempotent as
   * long as the vector index does not change.
   */
  private async syncVectorizeAll(): Promise<void> {
    if (!this.vectorizeIndex) return;
    const vectors: Array<{
      id: string;
      values: number[];
      metadata: Record<string, string | number | boolean>;
      namespace?: string;
    }> = [];
    for (const table of this.schema.tables.values()) {
      const indexes = [...(table.vectorIndexes?.values() ?? [])];
      if (indexes.length === 0) continue;
      const docs = this.asyncStore
        ? await this.asyncStore.scanAsync(table)
        : this.store.scan(table);
      for (const doc of docs) {
        for (const index of indexes) {
          const vector = documentVector(index, doc);
          if (!vector) continue;
          vectors.push({
            id: this.vectorizeId(table, index, doc._id),
            values: vector,
            metadata: this.vectorizeMetadata(table, index, doc),
            namespace: this.vectorizeNamespace,
          });
        }
      }
    }
    for (let i = 0; i < vectors.length; i += 100) {
      try {
        await this.vectorizeIndex.upsert(vectors.slice(i, i + 100));
      } catch (error) {
        console.error("[vultro] Vectorize initial sync failed:", error);
        break;
      }
    }
  }

  /** Waits for all Vectorize incremental writes to finish. */
  async flushVectorize(): Promise<void> {
    await this.vectorizePending;
    for (const component of this.components.values()) {
      await component.flushVectorize();
    }
  }

  /**
   * Vector search entry used by the dashboard / Custom Query.
   *
   * The system UDF already runs inside the Mutex, so this creates a read-only
   * transaction and reads the real vector index instead of the guest-side
   * full-table cosine approximation.
   */
  async vectorSearchForDashboard(
    tableName: string,
    indexName: string,
    vector: number[],
    limit: number,
    filters: Array<{
      op: string;
      field?: string;
      value?: unknown;
      clauses?: unknown[];
    }> = [],
  ): Promise<Array<{ _id: string; _score: number }>> {
    const tx = this.createReadTransaction();
    const builder = new FilterBuilder();
    const expressions = filters.map((clause) => vectorClauseExpression(clause, builder));
    const filter =
      expressions.length === 0
        ? undefined
        : expressions.length === 1
          ? () => expressions[0]!
          : () => builder.and(...expressions);
    return this.vectorSearch(tx, tableName, indexName, {
      vector,
      limit,
      ...(filter ? { filter } : {}),
    });
  }

  /**
   * Implements `ctx.vectorSearch(table, index, { vector, limit, filter })`.
   *
   * Reads the local persisted vector index by default and falls back to a document
   * scan when there is no index metadata. Returns Convex-shaped `{ _id, _score }`
   * sorted by descending cosine similarity.
   */
  private async vectorSearch(
    tx: Transaction | D1AsyncTransaction,
    tableName: string,
    indexName: string,
    options: {
      vector: number[];
      limit?: number;
      filter?: (builder: FilterBuilder) => Expression | boolean;
    },
  ): Promise<Array<{ _id: string; _score: number }>> {
    const table = this.store.getTable(tableName);
    const index = getVectorIndex(table, indexName);
    const queryVector = normalizeQueryVector(index, options?.vector);
    const limit = options?.limit ?? 10;
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new Error(`vectorSearch limit must be a positive integer, got ${limit}`);
    }
    if (limit > 256) {
      throw new Error(`vectorSearch limit must be <= 256, got ${limit}`);
    }

    let filterExpression: Expression | undefined;
    if (options?.filter) {
      const result = buildVectorFilter(options.filter);
      if (typeof result === "boolean") {
        if (!result) return [];
      } else {
        filterExpression = result;
      }
    }

    const matchesFilter = (doc: Doc) =>
      !filterExpression || Boolean(evaluateExpression(filterExpression, doc));

    // Prefer external Vectorize when configured; if the filter cannot be translated
    // into a Vectorize metadata filter, fall back to the local index so semantics do
    // not change.
    if (this.vectorizeIndex && !tx.hasPendingWrites(tableName)) {
      const userFilter = this.vectorizeFilter(filterExpression);
      if (userFilter) {
        try {
          const response = await this.vectorizeIndex.query(queryVector, {
            topK: limit,
            returnMetadata: true,
            namespace: this.vectorizeNamespace,
            filter: {
              ...userFilter,
              vultroIndex: {
                $eq: this.vectorizeKey(table, index),
              },
            },
          });
          const results: Array<{ _id: string; _score: number }> = [];
          for (const match of response.matches ?? []) {
            const docId = this.vectorizeDocId(table, index, match.id);
            if (!docId) continue;
            results.push({ _id: docId, _score: match.score });
          }
          tx.countVectorIndexQuery(
            vectorBytes(queryVector) * Math.max(1, results.length),
          );
          return results.sort(compareVectorResults).slice(0, limit);
        } catch (error) {
          console.error(
            "[vultro] Vectorize query failed; falling back to local index:",
            error,
          );
        }
      }
    }

    type Entry = { docId: string; vector: number[]; bytes: number };
    let entries: Entry[] | null = null;
    if (!tx.hasPendingWrites(tableName)) {
      if (tx.isAsync) {
        const asyncStore = tx.store as unknown as {
          vectorEntries?: (
            table: TableInfo,
            index: VectorIndexInfo,
          ) => Promise<Entry[] | null>;
        };
        if (asyncStore.vectorEntries) {
          entries = await asyncStore.vectorEntries(table, index);
        }
      } else {
        const syncStore = tx.store as DocumentStore;
        entries = syncStore.vectorEntries(table, index);
      }
    }

    const candidates: Array<{ doc: Doc; vector: number[]; bytes: number }> = [];
    if (entries) {
      for (const entry of entries) {
        const doc = await tx.get(tableName, entry.docId);
        if (!doc || !matchesFilter(doc)) continue;
        candidates.push({ doc, vector: entry.vector, bytes: entry.bytes });
      }
    } else {
      for (const doc of await tx.scan(tableName)) {
        if (!matchesFilter(doc)) continue;
        const vector = documentVector(index, doc);
        if (!vector) continue;
        candidates.push({ doc, vector, bytes: vectorBytes(vector) });
      }
    }

    let bytes = 0;
    const results = candidates.map((candidate) => {
      bytes += candidate.bytes;
      return {
        _id: candidate.doc._id,
        _score: cosineSimilarity(queryVector, candidate.vector),
      };
    });
    tx.countVectorIndexQuery(bytes);
    return results.sort(compareVectorResults).slice(0, limit);
  }

  /**
   * Compatibility layer for `ctx.db.system.get("_scheduled_functions", id)`.
   *
   * Official batch-worker / workpool read the system table to tell whether a looping
   * job is still pending and decide whether to reschedule. Vultro keeps jobs in
   * `_vultro_scheduled_jobs`, converted here into the Convex
   * `_scheduled_functions` document shape (at least `state.kind` and `scheduledTime`,
   * which batch-worker depends on).
   */
  private systemScheduledFunction(id: string): Promise<Record<string, unknown> | null> {
    const job = this.scheduler.get(id);
    if (!job) return Promise.resolve(null);
    const state =
      job.state === "pending"
        ? { kind: "pending" }
        : job.state === "running"
          ? { kind: "inProgress" }
          : job.state === "success"
            ? { kind: "success" }
            : job.state === "cancelled"
              ? { kind: "canceled" }
              : { kind: "failed", error: job.error ?? "scheduled function failed" };
    return Promise.resolve({
      _id: job.id,
      _creationTime: job.createdAt,
      name: job.path,
      args: job.args,
      scheduledTime: job.runAt,
      state,
    });
  }

  private createDatabaseReader(tx: Transaction | D1AsyncTransaction) {
    if (tx.isAsync) {
      const asyncTx = tx as D1AsyncTransaction;
      const get = (tableOrId: string, maybeId?: string) =>
        maybeId === undefined
          ? asyncTx.getById(tableOrId)
          : asyncTx.get(tableOrId, maybeId);
      return {
        get,
        query: (tableName: string) => new D1AsyncQueryBuilder(asyncTx, tableName),
        // Official components (workpool) use it to stamp the document commit time.
        vars: { commitTs: BigInt(asyncTx.commitTs) * 1_000_000n },
        normalizeId: (tableName: string, id: string) => {
          try {
            const table = this.store.getTable(tableName);
            const decoded = decodeDocumentId(id);
            return decoded.tableNumber === table.number ? id : null;
          } catch {
            return null;
          }
        },
        system: {
          get: (tableOrId: string, maybeId?: string) =>
            tableOrId === "_scheduled_functions"
              ? this.systemScheduledFunction(maybeId ?? tableOrId)
              : get(tableOrId, maybeId),
          query: (tableName: string) => new D1AsyncQueryBuilder(asyncTx, tableName),
          normalizeId: (tableName: string, id: string) => id,
        },
      };
    }

    const syncTx = tx as Transaction;
    const get = (tableOrId: string, maybeId?: string) => {
      const value =
        maybeId === undefined
          ? syncTx.getById(tableOrId)
          : syncTx.get(tableOrId, maybeId);
      return Promise.resolve(value);
    };
    return {
      get,
      query: (tableName: string) => new QueryBuilder(syncTx, tableName),
      // Official components (workpool) use it to stamp the document commit time.
      vars: { commitTs: BigInt(syncTx.commitTs) * 1_000_000n },
      normalizeId: (tableName: string, id: string) => {
        try {
          const table = this.store.getTable(tableName);
          const decoded = decodeDocumentId(id);
          return decoded.tableNumber === table.number ? id : null;
        } catch {
          return null;
        }
      },
      system: {
        get: (tableOrId: string, maybeId?: string) =>
          tableOrId === "_scheduled_functions"
            ? this.systemScheduledFunction(maybeId ?? tableOrId)
            : get(tableOrId, maybeId),
        query: (tableName: string) => new QueryBuilder(syncTx, tableName),
        normalizeId: (tableName: string, id: string) => id,
      },
    };
  }

  private createDatabaseWriter(tx: Transaction | D1AsyncTransaction) {
    const reader = this.createDatabaseReader(tx);

    const insert = async (tableName: string, document: Record<string, unknown>) =>
      tx.insert(tableName, document);

    // Supports both the newer Convex `patch(id, patch)` and the older `patch(table, id, patch)`.
    const patch = async (
      tableOrId: string,
      idOrPatch: string | Record<string, unknown>,
      maybePatch?: Record<string, unknown>,
    ) => {
      if (maybePatch === undefined) {
        const table = this.tableNameForId(tableOrId);
        await tx.patch(table, tableOrId, idOrPatch as Record<string, unknown>);
      } else {
        await tx.patch(tableOrId, idOrPatch as string, maybePatch);
      }
    };

    const replace = async (
      tableOrId: string,
      idOrDocument: string | Record<string, unknown>,
      maybeDocument?: Record<string, unknown>,
    ) => {
      if (maybeDocument === undefined) {
        const table = this.tableNameForId(tableOrId);
        await tx.replace(table, tableOrId, idOrDocument as Record<string, unknown>);
      } else {
        await tx.replace(tableOrId, idOrDocument as string, maybeDocument);
      }
    };

    const remove = async (tableOrId: string, maybeId?: string) => {
      if (maybeId === undefined) {
        const table = this.tableNameForId(tableOrId);
        await tx.delete(table, tableOrId);
      } else {
        await tx.delete(tableOrId, maybeId);
      }
    };

    return {
      ...reader,
      insert,
      patch,
      replace,
      delete: remove,
    };
  }

  private tableNameForId(id: string): string {
    const decoded = decodeDocumentId(id);
    const table = this.store.getTableByNumber(decoded.tableNumber);
    if (!table) {
      throw new Error(
        `Document ID belongs to an unknown table (number ${decoded.tableNumber})`,
      );
    }
    return table.name;
  }

  private createAuthContext(identity?: unknown) {
    return {
      // The production HTTP path does not verify JWTs yet and returns null by
      // default; the test package / custom callers can inject an identity through
      // RunOptions.identity.
      getUserIdentity: async () => identity ?? null,
      /**
       * Issues a short-lived access token with the deployment's own key.
       *
       * Convex Auth v2 calls it inside component mutations; the issuer is derived
       * from whether the caller sits in a component: the deployment URL for the app,
       * `<cloudUrl>/components/<component path>` for a component.
       */
      signJwt: async (input: {
        claims: Record<string, unknown>;
        expiresInSeconds: number;
      }) => {
        const issuer = this.namespace
          ? `${this.root.cloudUrl}/components/${this.namespace.split(".").join("/")}`
          : this.root.cloudUrl;
        return await this.root.deploymentJwtSigner.signJwt({
          claims: input.claims,
          expiresInSeconds: input.expiresInSeconds,
          issuer,
        });
      },
    };
  }

  /**
   * Tries the external provider first, then the local deployment verifier.
   *
   * An external verifier failure (null) must not block local tokens; only when both
   * fail is the token invalid, and the HTTP layer then returns 401.
   */
  private async verifyAnyToken(token: string): Promise<UserIdentity | null> {
    if (this.externalVerifyToken) {
      try {
        const external = await this.externalVerifyToken(token);
        if (external) return external;
      } catch {
        // Try the local verifier next.
      }
    }
    const local = await this.deploymentJwtSigner.verify(token);
    if (!local) return null;
    return identityFromPayload(local.payload);
  }
}

/** Document / validator type aliases for tests and higher-level tools. */
export type { Doc, AnyValidator, SchemaInfo };

/** Whether a value looks like a Convex validator (used by higher layers for argument checks). */
export function looksLikeValidator(value: unknown): value is AnyValidator {
  return isValidator(value);
}

/** Re-exports the document validation function so unit tests can verify schemas directly. */
export { validateDocument };

/**
 * Minimal compatibility implementation of Convex `ctx.meta.getTransactionMetrics()`.
 *
 * Official workflow / workpool only use it to decide whether to keep deleting in
 * batches. Vultro transactions have no hard quota, so reporting a plentiful budget
 * is enough.
 */
function emptyTransactionMetrics() {
  const unlimited = { used: 0, remaining: Number.MAX_SAFE_INTEGER };
  return {
    bytesRead: { ...unlimited },
    bytesWritten: { ...unlimited },
    databaseQueries: { ...unlimited },
    documentsRead: { ...unlimited },
    documentsWritten: { ...unlimited },
    functionsScheduled: { ...unlimited },
    scheduledFunctionArgsBytes: { ...unlimited },
  };
}

/** Turns an unknown error into a readable message. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Reads an environment variable safely; Workers / test environments may have no `process`. */
function readEnv(name: string): string | undefined {
  try {
    if (typeof process === "undefined" || !process.env) return undefined;
    const value = process.env[name];
    return typeof value === "string" && value.trim() !== "" ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Decides the public URL of the deployment.
 *
 * Priority: explicit `cloudUrl` → `CONVEX_CLOUD_URL` → `VULTRO_DEPLOYMENT_URL`
 * → `deploymentUrl` → `http://localhost`. Apart from an explicit `cloudUrl` and
 * `CONVEX_CLOUD_URL` (which the user already writes in full), every source gets the
 * API prefix appended, because Convex Auth's issuer / JWKS must match the address
 * clients actually use.
 */
function resolveCloudUrl(options: RuntimeOptions): string {
  const explicit = options.cloudUrl ?? readEnv("CONVEX_CLOUD_URL");
  if (explicit) return explicit.replace(/\/+$/, "");
  const base = (
    options.deploymentUrl ??
    readEnv("VULTRO_DEPLOYMENT_URL") ??
    "http://localhost"
  ).replace(/\/+$/, "");
  const prefix = (options.prefix ?? "").replace(/\/+$/, "");
  if (!prefix || base.endsWith(prefix)) return base;
  return `${base}${prefix}`;
}

/** Converts a filter clause from Custom Query into a core FilterBuilder expression. */
function vectorClauseExpression(
  clause: { op: string; field?: string; value?: unknown; clauses?: unknown[] },
  builder: FilterBuilder,
): Expression {
  if (clause.op === "and" || clause.op === "or") {
    const items = (clause.clauses ?? []) as Array<{
      op: string;
      field?: string;
      value?: unknown;
      clauses?: unknown[];
    }>;
    const expressions = items.map((item) => vectorClauseExpression(item, builder));
    return clause.op === "and" ? builder.and(...expressions) : builder.or(...expressions);
  }
  const field = builder.field(String(clause.field ?? ""));
  const value = jsonToConvex(clause.value);
  switch (clause.op) {
    case "eq":
      return builder.eq(field, value);
    case "neq":
      return builder.neq(field, value);
    case "lt":
      return builder.lt(field, value);
    case "lte":
      return builder.lte(field, value);
    case "gt":
      return builder.gt(field, value);
    case "gte":
      return builder.gte(field, value);
    default:
      throw new Error(`Unsupported vector filter operator "${clause.op}".`);
  }
}
