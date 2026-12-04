/**
 * ============================================================================
 * @vultro/core
 * ============================================================================
 *
 * 一个运行在 Cloudflare Durable Objects 上的 Convex 兼容后端运行时。
 *
 * 设计目标：
 * 1. 用户函数写法与 Convex 一致（`query` / `mutation` / `action` + `ctx.db`）；
 * 2. 官方 `convex` 客户端可以直连（HTTP API + WebSocket 同步协议）；
 * 3. 不依赖任何 `@concavejs/*` 包；
 * 4. 核心逻辑（存储、事务、查询、同步协议）全部在本包内，平台相关代码
 *    只有 Durable Object / Worker 的薄适配层。
 *
 * 典型用法：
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

export {
  createHyperdriveDocumentStore,
  PostgresD1Database,
  translatePostgresSql,
  type HyperdriveClientLike,
} from "./hyperdrive.ts";
export {
  createMysqlDocumentStore,
  MysqlD1Database,
  translateMysqlSql,
  type MysqlClientLike,
} from "./mysql.ts";
export { ShardedAsyncDocumentStore } from "./d1-sharded.ts";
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

// Convex HTTP API（含 /_storage 与自定义 httpRouter）
export {
  createHttpApi,
  type HttpApi,
  type HttpApiOptions,
  type HttpRequestContext,
} from "./http.ts";

// 身份（ctx.auth）
export {
  createJwksVerifier,
  identityFromPayload,
  type JwksVerifierOptions,
  type TokenVerifier,
  type UserIdentity,
} from "./auth.ts";
// deployment 本地 JWT（ctx.auth.signJwt / JWKS）
export {
  DeploymentJwtSigner,
  readDeploymentPrivateKey,
  type JwksDocument,
  type JwtClaims,
  type SignJwtOptions,
  type VerifiedJwt,
} from "./jwt.ts";

// 云团队 / 账单与自定义域名配置（平台适配层读取环境变量时使用）
export type { CloudAccountConfig, CloudflareDomainConfig } from "./project.ts";

// 函数 console 日志捕获；测试默认不转发到真实 console（避免预期错误刷屏）。
export { setConsoleLogForwarding, type CapturedLogLine } from "./logging.ts";

// 文件存储 / 计划任务 / cron
export {
  StorageService,
  MAX_STORAGE_BYTES,
  type FileMetadata,
  type StorageFile,
  type StorageListOptions,
  type StorageListResult,
} from "./storage.ts";
// 文件字节后端适配器：R2 / S3 / 本地磁盘共用同一个 `BlobStore` 接口。
export {
  createR2BlobStore,
  type BlobStore,
  type BlobStoreObject,
  type BlobStorePutOptions,
  type R2BucketLike,
  type R2ObjectBodyLike,
  type R2StorageOptions,
} from "./blob-store.ts";
export {
  D1DeploymentStore,
  D1CachedDocumentStore,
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
} from "./crons.ts";

// Convex components（显式 schema + modules 注册）
export {
  createRuntimeGraph,
  listComponentInfo,
  type ComponentDefinitionInput,
  type RuntimeGraphOptions,
} from "./components.ts";

// 运行时核心（单元测试与高级用法可直接使用）
export {
  Runtime,
  looksLikeValidator,
  type RuntimeOptions,
  type RunResult,
  type QueryResult,
  // 平台适配层（`@vultro/runtime-cf` / `@vultro/runtime-bun`）需要的扩展点类型：
  // 远程存储 / 调度器代理（isolated 执行时通过 RPC 代理到事务器）。
  type RemoteStorageLike,
  type RemoteSchedulerLike,
} from "./runtime.ts";

// 存储 / 事务 / 查询
export {
  DocumentStore,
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

// SQL 抽象与适配器（平台层把 DO SqlStorage / Bun.SQL 适配成 SqlExecutor）
export {
  createDurableObjectSqlExecutor,
  createSqlExecutorFromQueryable,
  type SqlCursor,
  type SqlExecutor,
  type SqlStorageLike,
  type SqlValue,
} from "./sql.ts";

// 同步引擎（平台无关；`@vultro/runtime-cf` 与 `@vultro/runtime-bun` 共用同一份协议实现）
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

// 函数构建器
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

// 函数注册与 API 代理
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

// Schema 归一化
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

// Convex 值工具（官方 convex/values 的再导出，不是 concavejs）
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

// Vultro schema 扩展：支持 `v.string().meta({ title, description })`
export {
  v,
  validatorMeta,
  describeValidators,
  type ValidatorMeta,
  type WithMeta,
} from "./schema-values.ts";

// Convex 兼容的文档 ID 编解码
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

// 同步协议（供测试、调试与自定义客户端使用）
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

// 类型别名：与 Convex 用户代码中常见的 `Id<"table">` 保持一致。
export type Id<TableName extends string = string> = string & {
  readonly __tableName?: TableName;
};
export type { SchemaInfo as NormalizedSchema } from "./schema.ts";
