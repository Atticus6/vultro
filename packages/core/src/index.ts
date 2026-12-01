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

// Cloudflare 组合入口：返回 VultroDO / VultroSyncDO / Worker
export { createRuntime } from "./durable-objects.ts";
export {
  defineConcave,
  type ConcaveComposition,
  type ConcaveRequiredBinding,
  type ConcaveWranglerFragment,
  type DefineConcaveOptions,
} from "./define.ts";
export {
  createConcaveDataServiceRpc,
  createSyncTransportRpc,
  createUdfExecutorRpc,
  PlainRpcEntrypoint,
  type RpcBindingNames,
  type RpcEntrypointOptions,
} from "./rpc.ts";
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
export {
  createIsolatedUdfExecutor,
  RemoteDocumentStore,
  type IsolatedDataServiceLike,
  type IsolatedUdfExecutorOptions,
} from "./isolated.ts";
export {
  createSyncCoordinatorDO,
  type SyncCoordinatorOptions,
} from "./sync-coordinator.ts";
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

// Worker 入口（测试 / 自定义路由可单独使用）
export { createRuntimeWorker } from "./worker.ts";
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
export { createHttpApi, type HttpApi, type HttpApiOptions } from "./http.ts";

// Embedded Dashboard API（/_dashboard/api/*）
export { DashboardService, type DashboardOptions } from "./dashboard.ts";

// 身份（ctx.auth）
export {
  createJwksVerifier,
  type JwksVerifierOptions,
  type TokenVerifier,
  type UserIdentity,
} from "./auth.ts";

// 文件存储 / 计划任务 / cron
export {
  StorageService,
  MAX_STORAGE_BYTES,
  type FileMetadata,
  type StorageFile,
  type StorageListOptions,
  type StorageListResult,
  type R2BucketLike,
  type R2ObjectBodyLike,
  type R2StorageOptions,
} from "./storage.ts";
export {
  D1DeploymentStore,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type D1DeploymentSummary,
} from "./d1.ts";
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
} from "./database.ts";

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
  getFunctionName,
  normalizeModuleName,
  canonicalizePath,
  type RegisteredFunction,
} from "./registry.ts";

// Schema 归一化
export {
  readSchema,
  getTable,
  getIndex,
  type SchemaInfo,
  type TableInfo,
  type IndexInfo,
} from "./schema.ts";

// Convex 值工具（官方 convex/values 的再导出，不是 concavejs）
export {
  v,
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
} from "./sync-protocol.ts";

// 类型别名：与 Convex 用户代码中常见的 `Id<"table">` 保持一致。
export type Id<TableName extends string = string> = string & {
  readonly __tableName?: TableName;
};
export type { SchemaInfo as NormalizedSchema } from "./schema.ts";
