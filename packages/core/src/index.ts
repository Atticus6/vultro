/**
 * ============================================================================
 * @vultro/core
 * ============================================================================
 *
 * A Convex-compatible backend runtime that runs on Cloudflare Durable Objects.
 *
 * Design goals:
 * 1. User functions are written just like in Convex (`query` / `mutation` / `action` +
 *    `ctx.db`);
 * 2. The official `convex` client can connect directly (HTTP API + WebSocket sync
 *    protocol);
 * 3. No dependency on any `@concavejs/*` package;
 * 4. All core logic (storage, transactions, queries, sync protocol) lives in this
 *    package; platform-specific code is limited to a thin Durable Object / Worker adapter
 *    layer.
 *
 * Typical usage:
 *
 * ```ts
 * import { createRuntime } from "@vultro/core";
 * import schema from "../convex/schema";
 * import * as messages from "../convex/messages";
 *
 * const runtime = createRuntime({ schema, modules: { messages } });
 *
 * export const { VultroDO, VultroSyncDO } = runtime;
 * export default runtime.worker;
 * ```
 */

export { HttpVectorizeIndex, type VectorizeIndexLike } from "./vector.ts";
export {
  buildSyncShardMap,
  continentToRegion,
  parseSyncShardMap,
  resolveRequestRegion,
  resolveSyncRouting,
  resolveSyncShardMapFromEnv,
  selectSyncShardFromMap,
  syncShardMapKey,
  type SyncShardMap,
  type SyncShardMapEntry,
  type SyncShardMapKvLike,
  type SyncShardReport,
  type SyncRoutingConfig,
} from "./sync-topology.ts";

export {
  DEFAULT_SYNC_REGIONS,
  DEFAULT_SYNC_SHARDS,
  MAX_SYNC_SHARDS,
  SYNC_REGION_HINTS,
  resolveSyncRegions,
  resolveSyncShardCount,
  selectSyncShard,
  shardForRegion,
  syncShardName,
  syncShardNames,
  syncShardRegion,
  type SyncRegionHint,
} from "./sync-topology.ts";

// Convex HTTP API (including /_storage and custom httpRouter)
export {
  createHttpApi,
  type HttpApi,
  type HttpApiOptions,
  type HttpRequestContext,
} from "./http.ts";

// Identity (ctx.auth)
export {
  createJwksVerifier,
  identityFromPayload,
  type JwksVerifierOptions,
  type TokenVerifier,
  type UserIdentity,
} from "./auth.ts";
// deployment-local JWT (ctx.auth.signJwt / JWKS)
export {
  DeploymentJwtSigner,
  readDeploymentPrivateKey,
  type JwksDocument,
  type JwtClaims,
  type SignJwtOptions,
  type VerifiedJwt,
} from "./jwt.ts";

// Cloud team / billing and custom domain config (used when the platform adapter layer
// reads environment variables)
export type { CloudAccountConfig, CloudflareDomainConfig } from "./project.ts";

// Function console log capture; tests don't forward to the real console by default (keeps
// expected errors from flooding output).
export { setConsoleLogForwarding, type CapturedLogLine } from "./logging.ts";

// The file storage abstraction lives at core's `@vultro/core/storage` subpath; concrete
// backends live in `@vultro/storage-r2` / `-local` / `-s3`; core no longer bundles any
// object storage implementation.
export {
  StorageService,
  MAX_STORAGE_BYTES,
  type BlobStore,
  type BlobStoreObject,
  type BlobStorePutOptions,
  type FileMetadata,
  type Storage,
  type StorageBackend,
  type StorageFactory,
  type StorageRuntime,
  type StorageFile,
  type StorageListOptions,
  type StorageListResult,
  type StoragePersistence,
  type StorageSnapshotFile,
} from "./storage/index.ts";
// Document store backend selector (sqlite / d1 / postgres / mysql).
export type {
  DocStoreBackend,
  DocStoreContext,
  DocStoreKind,
  DocStoreRuntime,
  PostgresClientLike,
  MysqlClientLike,
} from "./docstore.ts";
export { AsyncCachedDocumentStore } from "./async-cached-store.ts";
export {
  D1DeploymentStore,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type D1DeploymentSummary,
  type D1ResultLike,
} from "./d1.ts";
export {
  D1AsyncTransaction,
  D1AsyncQueryBuilder,
  type D1AsyncStoreLike,
} from "./d1-query.ts";
export {
  SchedulerService,
  type ScheduledJob,
  type ScheduledJobKind,
  type ScheduledJobState,
  type ScheduledJobListOptions,
  type ScheduledJobListResult,
} from "./scheduler.ts";
export {
  CronService,
  computeNextRun,
  parseCron,
  type CronJob,
  type CronSchedule,
  type CronSpec,
  type CronStore,
} from "./crons.ts";
export {
  type SchedulerDriver,
  type SchedulerDriverContext,
  type SchedulerDriverFactory,
} from "./scheduler-driver.ts";

// Convex components (explicit schema + modules registration)
export {
  createRuntimeGraph,
  listComponentInfo,
  type ComponentDefinitionInput,
  type RuntimeGraphOptions,
} from "./components.ts";

// Runtime core (usable directly in unit tests and advanced use cases)
export {
  Runtime,
  looksLikeValidator,
  type RuntimeOptions,
  type RunResult,
  type QueryResult,
  // Extension-point types required by the platform adapter layer (`@vultro/runtime-cf` /
  // `@vultro/runtime-bun`): Remote storage / scheduler proxy (proxied to the transactor
  // via RPC during isolated execution).
  type RemoteStorageLike,
  type RemoteSchedulerLike,
} from "./runtime.ts";

// Storage / transactions / queries
export {
  type DocumentStore,
  ScopedDocumentStore,
  Transaction,
  QueryBuilder,
  IndexRangeBuilder,
  FilterBuilder,
  fieldValue,
  type Doc,
  type HistoryEntry,
  type PaginationOptions,
  type PaginationResult,
  type PendingWrite,
} from "./database.ts";

// SQL abstraction and adapters (the platform layer adapts DO SqlStorage / Bun.SQL into a
// SqlExecutor)
export {
  createDurableObjectSqlExecutor,
  createSqlExecutorFromQueryable,
  type SqlCursor,
  type SqlExecutor,
  type SqlStorageLike,
  type SqlValue,
} from "./sql.ts";

// Sync engine (platform-agnostic; `@vultro/runtime-cf` and `@vultro/runtime-bun` share
// one protocol implementation)
export {
  SyncEngine,
  isLocalHost,
  syncSocketDataToString,
  type SyncConnection,
  type SyncEngineOptions,
  type SyncQueryEntry,
  type SyncSocketLike,
  type SyncTransactor,
} from "./sync-engine.ts";

// Function builder
export {
  query,
  internalQuery,
  mutation,
  internalMutation,
  action,
  internalAction,
  httpAction,
  type AnyFunction,
  type ConvexFunctionRef,
  type FunctionDefinition,
  type FunctionKind,
} from "./functions.ts";

// Function registration and API proxy
export {
  FunctionRegistry,
  api,
  internal,
  createApiProxy,
  makeFunctionReference,
  makeComponentFunctionReference,
  getFunctionName,
  resolveFunctionReference,
  normalizeModuleName,
  canonicalizePath,
  type RegisteredFunction,
  type ResolvedFunctionReference,
} from "./registry.ts";

// Schema normalization
export {
  readSchema,
  getTable,
  getIndex,
  type SchemaInfo,
  type TableInfo,
  type IndexInfo,
  type SearchIndexInfo,
  type VectorIndexInfo,
} from "./schema.ts";

// Convex value utilities (re-exports of the official convex/values, not concavejs)
export {
  ConvexError,
  ValidationError,
  convexToJson,
  jsonToConvex,
  compareValues,
  compareValuesSafe,
  validateValue,
  validateDocument,
  serializeError,
  type AnyValidator,
} from "./values.ts";

// Vultro schema extension: supports `v.string().meta({ title, description })`
export {
  v,
  validatorMeta,
  describeValidators,
  type ValidatorMeta,
  type WithMeta,
} from "./schema-values.ts";

// Convex-compatible document ID codec
export {
  encodeDocumentId,
  decodeDocumentId,
  isValidDocumentId,
  newDocumentId,
  generateInternalId,
  base32Encode,
  base32Decode,
  type DocumentIdParts,
} from "./id-codec.ts";

// Sync protocol (for tests, debugging, and custom clients)
export {
  encodeU64,
  decodeU64,
  initialVersion,
  versionWithTimestamp,
  type SyncVersion,
  type ClientMessage,
  type ServerMessage,
  type TransitionMessage,
  type QueryResultModification,
  type ConnectMessage,
  type QuerySetModification,
  type ModifyQuerySetMessage,
  type MutationMessage,
  type ActionMessage,
  type AuthenticateMessage,
  type EventMessage,
  type MutationResponseMessage,
  type ActionResponseMessage,
  type AuthErrorMessage,
  type FatalErrorMessage,
  type PingMessage,
} from "./sync-protocol.ts";

// Type alias: matches the common `Id<"table">` used in Convex user code.
export type Id<TableName extends string = string> = string & {
  readonly __tableName?: TableName;
};
export type { SchemaInfo as NormalizedSchema } from "./schema.ts";
