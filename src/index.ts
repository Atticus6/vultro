/**
 * ============================================================================
 * @flat/core
 * ============================================================================
 *
 * Convex 兼容的后端内核：函数注册、事务、查询构建器、同步协议、HTTP API。
 * 所有平台能力（SQL / KV / WebSocket）都是注入的接口，因此同一份内核既
 * 可以跑 Nitro Node 预设，也可以跑 Cloudflare / Deno / Vercel —— 差异由
 * `@flat/nitro` 通过 Nitro 的 database / kv / websocket 抽象吸收。
 */

export {
  defineSchema,
  defineTable,
  getTableInfo,
  isSchemaDefinition,
  isTableDefinition,
  normalizeSchema,
  readSchema,
  type AnyValidator,
  type IndexDefinition,
  type SchemaDefinition,
  type SchemaInfo,
  type TableDefinition,
  type TableInfo,
  type ValidatorLike,
} from "./schema.ts";
export {
  action,
  httpAction,
  internalAction,
  internalMutation,
  internalQuery,
  isFunctionDefinition,
  makeFunctionReference,
  mutation,
  query,
  type FunctionDefinition,
  type FunctionDefinitionInput,
  type FunctionKind,
} from "./functions.ts";
export {
  Engine,
  decodeArgsArray,
  normalizePathPrefix,
  type BatchQuery,
  type HttpActionMatch,
  type ComponentDefinitionInput,
  type EngineOptions,
  type IntegrationConfig,
  type JobTimer,
  type ConvexRegistry,
  type ExecutionMetric,
  type MutationResult,
  type RegistryArgs,
  type RegistryPath,
  type RegistryReturns,
  type RegisteredFunction,
  type RunOptions,
  type UsageLimit,
} from "./engine.ts";
export {
  type CronRunRecord,
  type ExecutionCaller,
  type ExecutionMeta,
  type ExecutionResources,
  type IdentityType,
  type PlatformAck,
  type PlatformAuth,
  type TelemetryBatch,
  type TelemetryPoint,
  type TelemetrySink,
  type VultroPlatform,
  type VultroPlatformService,
} from "./platform.ts";
export {
  createSystemModules,
  schemaJson,
  shapesJson,
  validatorJson,
} from "./system.ts";
export {
  computeNextRun,
  parseCron,
  readCronSpecs,
  type CronSchedule,
  type CronSpec,
} from "./crons.ts";
export {
  ArgumentValidationError,
  ReturnsValidationError,
  ValidationError,
  validateArgs,
  validateReturns,
  validateValue,
} from "./validation.ts";
export {
  functionCallCountTopK,
  latencyPercentiles,
  parseMetricsWindow,
  udfRate,
  type DashboardSeries,
  type DashboardTimestamp,
  type MetricsLog,
  type MetricsWindow,
} from "./app-metrics.ts";
export {
  DocumentStore,
  createDocumentId,
  type ConvexDocument,
  type SqlDatabase,
  type SqlStatement,
  type WriteOperation,
} from "./store.ts";
export {
  DatabaseReader,
  DatabaseWriter,
  DocumentQuery,
  FilterBuilder,
  IndexRangeBuilder,
  createPendingState,
  type PendingState,
} from "./database.ts";
export {
  StorageService,
  createActionContext,
  createMutationContext,
  createQueryContext,
  resolveFunctionPath,
  resolveFunctionReference,
  type ResolvedFunctionReference,
  type ActionContext,
  type FunctionReferenceLike,
  type HttpActionContext,
  type KeyValueStore,
  type MutationContext,
  type QueryContext,
  type SchedulerApi,
  type StorageApi,
  type StorageFileEntry,
  type StorageListResult,
  type StorageMetadata,
} from "./context.ts";
export {
  createHttpHandler,
  isSettingsRequest,
  isSystemRequest,
  type HttpHandlerOptions,
  type HttpRequestContext,
} from "./http.ts";
export {
  SyncEngine,
  type SyncConnection,
  type SerializedSyncConnection,
  type SyncEngineOptions,
  type SyncQueryEntry,
  type SyncSocket,
} from "./sync.ts";
export {
  ConvexError,
  compareValues,
  convexToJson,
  jsonToConvex,
  serializeError,
  type SerializedError,
} from "./values.ts";
// Vultro schema 扩展：支持 `v.string().meta({ title, description })`
export {
  describeValidators,
  v,
  validatorMeta,
  type ValidatorMeta,
  type WithMeta,
} from "./schema-values.ts";

export { convexAuthOptions, type ConvexAuthOptions } from "./convex-auth.ts";
