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
import { CronService, type CronJob, type CronSpec } from "./crons.ts";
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
 * 官方 Convex 组件（workflow / workpool 等）会通过 `convex/server` 的
 * `createFunctionHandle()` 请求函数句柄。Convex 后端用 syscall 实现，
 * Vultro 这边把「句柄」定义为可直接解析的函数路径字符串：
 *
 * - app 函数：`"workflows:myWorkflow"`
 * - 组件内函数：`"_reference/childComponent/<mount>/<module>/<export>"`，
 *   运行时已有组件引用解析逻辑。
 *
 * 这里安装一个最小 syscall 兼容层，避免官方组件在 Vultro 上直接抛
 * "Convex is not defined"。只处理函数句柄；其它 syscall 仍然报错，
 * 避免静默行为不一致。
 */
const globalConvex = globalThis as unknown as {
  Convex?: {
    asyncSyscall?: (op: string, arg: string) => Promise<string>;
    syscall?: (op: string, arg: string) => string;
  };
};
/**
 * 当前执行上下文的 runtime namespace；用于把函数句柄编码成绝对路径。
 *
 * 用 `AsyncLocalStorage` 而不是全局栈：两个组件的 action 可能并发执行，
 * 全局栈会让 A 在 await 恢复后看到 B 的 namespace。ALS 把状态绑定到
 * 当前异步调用链，嵌套调用和并发调用都能正确隔离。
 */
const handleNamespaceStorage = new AsyncLocalStorage<string>();

function currentHandleNamespace(): string {
  return handleNamespaceStorage.getStore() ?? "";
}

/** 在一段 handler 执行期间记录 namespace，供 createFunctionHandle 使用。 */
async function withHandleNamespace<T>(
  namespace: string,
  fn: () => T | Promise<T>,
): Promise<T> {
  return handleNamespaceStorage.run(namespace, async () => await fn());
}

/** 把 Convex 的函数地址编码成 Vultro 句柄。 */
function encodeFunctionHandle(address: {
  name?: string;
  reference?: string;
  functionHandle?: string;
}): string {
  const namespace = currentHandleNamespace();
  if (address.name) {
    // 已经是 Vultro 句柄（workpool 会把句柄再次传给 createFunctionHandle）
    // 时直接复用，避免出现 vultro://a/vultro://b 的双重编码。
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
 * 运行时：函数执行、事务边界、上下文注入
 * ============================================================================
 *
 * 这个文件把「存储层」和「函数注册表」组合成一个可执行的 Convex 后端：
 *
 * - `runQuery`    ：只读，串行执行，保证读到的是一致快照；
 * - `runMutation` ：在事务中执行，成功后原子提交并返回新版本号；
 * - `runAction`   ：可执行任意副作用，通过 ctx 间接调用 query/mutation。
 *
 * 所有数据库访问都通过一把异步互斥锁串行化。Durable Object 本身是单线程的，
 * 但用户函数里可能出现 `await`，如果不加锁，两个 mutation 的 overlay 会
 * 交错，破坏事务语义。串行化换来了简单且可靠的正确性，适合当前单 DO 的规模。
 */

/** 简单的异步互斥锁：保证同一时刻只有一个数据库任务在执行。 */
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

/** Health 页并发指标使用的函数类型。 */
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
    /** 调用方本地已生成的 job id；保证提交前后引用一致。 */
    id?: string,
  ): Promise<string>;
  cancel(id: string): Promise<void>;
}

export interface RuntimeOptions {
  /** SQL 执行器（Durable Object SQLite 或测试用 bun:sqlite）。 */
  sql: SqlExecutor;
  /** `defineSchema()` 的返回值；也可以直接传已归一化的 SchemaInfo。 */
  schema?: unknown;
  /** 模块映射：`{ messages: import * as messages }`。 */
  modules: Record<string, unknown>;
  /** 每次成功提交后的回调，用于通知同步层。 */
  onCommit?: (version: number) => void;
  /**
   * 最近一个计划任务的执行时间（Unix ms）。
   *
   * Durable Object 用它在 `setAlarm` 上设置定时器；测试可以忽略，
   * 直接调用 `runDueScheduledJobs()`。
   */
  onSchedule?: (runAt: number) => void;
  /**
   * deployment 的公开地址，用于 `ctx.storage.getUrl()` /
   * `generateUploadUrl()` 返回绝对 URL。未配置时返回相对路径。
   */
  deploymentUrl?: string;
  /**
   * 集成投递使用的 fetch；测试可注入，生产默认 globalThis.fetch。
   */
  integrationFetch?: IntegrationFetch;
  /**
   * Worker 路由前缀（例如 `"/v1"`）。未配置 `deploymentUrl` 时，存储 URL 会
   * 带上它，避免 `fetch("/_storage/upload")` 绕进静态资源 404。
   */
  prefix?: string;
  /** 存储 / 调度器命名空间；组件 Runtime 使用组件名。 */
  namespace?: string;
  /** 顶层 app Runtime；组件 Runtime 通过它解析绝对函数句柄。 */
  root?: Runtime;
  /**
   * 文件存储工厂（`@vultro/core/storage`）。
   *
   * 每个运行时包都会提供一个默认实现：Cloudflare 是 DO SQLite + R2，
   * Bun / Node 是原生 SQLite + 本地文件夹。Runtime 按 namespace 调用它，
   * 因此组件会拿到隔离的元数据视图。
   *
   * 未配置时退回下面的 `blobs` / `r2` 便捷参数（测试与嵌入式用法）。
   */
  storage?: StorageFactory;
  /**
   * Worker env / 进程环境；传给 Storage 后端解析 R2 / S3 绑定与凭据。
   *
   * 只应传递运行时可安全暴露给业务代码的绑定；不要把 admin token 等
   * 凭据塞进来（Storage 本身只需要对象存储配置）。
   */
  env?: Record<string, unknown>;
  /**
   * 文件字节后端（R2 / S3 / 本地磁盘）。
   *
   * 仅在未提供 `storage` 时使用；未配置时字节只存在 DO SQLite 的 base64
   * 副本里。配置后元数据仍留在 SQLite / D1，字节双写到这里并优先从这里读。
   */
  blobs?: BlobStore;
  /**
   * 文档存储后端包选择器（`pgStore()` / `d1Store()` 等）。
   *
   * 提供后由后端的 `create()` 构造 DocumentStore；未提供时按 `store` /
   * `storeFactory` / SQL / D1 的既有规则选择。
   */
  docStore?: DocStoreBackend;
  /** 当前运行时；传给后端包的 `create(runtime, context)` 做环境区分。 */
  runtime?: DocStoreRuntime;
  /**
   * 已初始化好的 DocumentStore。
   *
   * 组件运行时用它来共享父 Runtime 的 SQLite/事务锁；普通运行时不需要传。
   */
  store?: DocumentStore;
  /**
   * 自定义 DocumentStore 工厂。
   *
   * D1 直连模式用它把 schema 交给 `AsyncCachedDocumentStore`；普通模式不传，
   * Runtime 会创建默认的 DO SQLite DocumentStore。
   */
  storeFactory?: (schema: SchemaInfo) => DocumentStore;
  /**
   * 内部服务后端。`d1` 时 scheduler / cron / storage / snapshot 也使用 D1，
   * 不再依赖 DO SQLite；文档 store 仍由 `storeFactory` 决定。
   */
  backend?: "sqlite" | "d1";
  /** D1 直连模式使用的数据库绑定。 */
  d1?: D1DatabaseLike;
  /** Postgres 文档存储 client；由配置 / 自定义入口注入。 */
  postgres?: {
    client: PostgresClientLike;
  };
  /** MySQL / TiDB 文档存储 client；由配置 / 自定义入口注入。 */
  mysql?: {
    client: MysqlClientLike;
  };
  /** isolated 执行时通过 DATA_SERVICE 代理 storage / scheduler。 */
  remote?: {
    storage?: RemoteStorageLike;
    scheduler?: RemoteSchedulerLike;
  };
  /** 外部 Cloudflare Vectorize 索引；配置后 ctx.vectorSearch 优先使用它。 */
  vectorize?: {
    index: VectorizeIndexLike;
    /** Vectorize namespace；默认 "vultro"。 */
    namespace?: string;
  };
  /** 自定义域名验证 / Workers Custom Domains 绑定所需的 Cloudflare 配置。 */
  cloudflare?: CloudflareDomainConfig;
  /** 云团队 / 账单端点配置。 */
  cloudAccount?: CloudAccountConfig;
  /** 共享的互斥锁；组件运行时必须和父 Runtime 共用同一把锁。 */
  lock?: { run<T>(fn: () => Promise<T> | T): Promise<T> };
  /**
   * JWT 校验器（例如 `createJwksVerifier`）。
   *
   * 未配置时仍然可以校验本 deployment `ctx.auth.signJwt()` 签发的令牌；
   * 这里配置的校验器用于外部身份提供方（Clerk / Auth0 / OIDC 等）。
   */
  verifyToken?: TokenVerifier;
  /**
   * deployment 的公开地址（含 API 前缀），例如 `https://example.com/v1`。
   *
   * `ctx.auth.signJwt()` 用它生成 `iss`，`/.well-known/jwks.json` 也挂在
   * 同一个地址下。省略时依次尝试 `CONVEX_CLOUD_URL`、
   * `VULTRO_DEPLOYMENT_URL`，最后退回 `http://localhost` + prefix。
   */
  cloudUrl?: string;
  /** 本地 deployment JWT 签发器配置。 */
  jwt?: {
    /** 固定私钥 JWK；多实例部署时用于共享签名密钥。 */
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
 * 仪表盘使用的执行日志。
 *
 * 当前记录函数执行的元数据（路径、类型、耗时、成功/失败、版本号），
 * 不拦截 `console.log`；用户函数的 console 输出仍然进入 Worker 日志。
 */
/** 单次执行的额外选项（测试身份等）。 */
export interface RunOptions {
  /** 测试 / 自定义调用方注入的身份，`ctx.auth.getUserIdentity()` 会返回它。 */
  identity?: unknown;
  /**
   * 是否允许调用 `_system/*` 系统 UDF。
   *
   * 只有 dashboard 的 Admin 请求 / 本机 WebSocket 会设置它；普通客户端
   * 仍然不能访问系统函数。
   */
  allowSystem?: boolean;
  /** 目标组件路径（由组件函数引用解析而来）。 */
  componentPath?: string;
  /** `componentPath` 是否从 deployment 根开始（函数句柄使用）。 */
  rootScoped?: boolean;
}

/** 与官方 dashboard `UsageStats` 对齐的资源使用统计。 */
export interface ExecutionUsageStats {
  memoryUsedMb: number | null;
  databaseReadBytes: number;
  databaseWriteBytes: number;
  databaseIoReadBytes: number;
  databaseIoWriteBytes: number;
  databaseReadDocuments: number;
  /** Vultro 额外记录写入文档数；官方结构没有该字段，dashboard 会忽略。 */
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
  /** 函数内部 `console.*` 产生的结构化日志。 */
  logLines: CapturedLogLine[];
  /** 本次调用的资源使用估算。 */
  usageStats: ExecutionUsageStats;
  /** 参数 / 返回值的近似大小，供 dashboard 的 drilldown 展示。 */
  args?: string[];
  returnBytes?: number;
  caller: string;
  identityType: string;
}

/** 全 0 的 usage 统计；没有事务的 action / 系统调用使用它。 */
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

/** 批量 query 的输入；同步层一次广播会复用同一个只读事务。 */
export interface BatchQuery {
  path: string;
  args: Record<string, unknown>;
  /** 只允许公开函数（WebSocket 订阅必须开启）。 */
  publicOnly?: boolean;
}

/** 批量 query 的单条结果。 */
export interface BatchQueryResult {
  path: string;
  ok: boolean;
  result?: unknown;
  error?: unknown;
}

/**
 * 运行时核心。
 *
 * 一个 Durable Object 实例持有一个 Runtime；测试里也可以直接创建。
 */
/**
 * mutation 执行期间收集的副作用。
 *
 * 只有事务提交成功后才把 schedule / cancel 真正写到 SQLite，保证
 * 「mutation 失败不会留下幽灵计划任务」。
 */
interface MutationEffects {
  /** 任务 + 发起它的 runtime；组件内部调度的任务必须写回组件 scheduler。 */
  schedules: Array<{ job: ScheduledJob; runtime: Runtime }>;
  cancels: Array<{ id: string; runtime: Runtime }>;
  /**
   * 待删除的文件字节。
   *
   * **必须延迟到事务提交之后**才真正删：`ctx.storage` 的字节在事务之外，
   * 如果 mutation 中途抛错回滚，文档会恢复但字节已经没了——那条记录就变成
   * 「元数据还在、内容读不到」的坏数据（已实测复现）。
   *
   * 反过来的代价是：提交成功但删除失败时留下孤儿字节。这是更安全的取舍——
   * 孤儿文件只浪费空间，不会破坏可见数据。
   */
  storageDeletes: Array<{ id: string; runtime: Runtime }>;
  /** 参与本次事务、且需要同步 Vectorize 的组件 runtime。 */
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

/** 官方 `httpRouter()` 返回对象的最小结构。 */
interface HttpRouterLike {
  isRouter: true;
  lookup(path: string, method: string): [unknown, string, string] | null;
  getRoutes(): Array<[string, string, unknown]>;
}

/** 一条 HTTP action 路由匹配结果。 */
export interface HttpActionMatch {
  handler: unknown;
  method: string;
  routePath: string;
  /** 实际用于执行 handler 的请求路径（去掉 /_http 前缀）。 */
  requestPath: string;
}

export class Runtime {
  /** 当前 runtime 的组件路径（app 为空字符串），用于生成函数句柄。 */
  private readonly handleNamespace: string;
  /** 顶层 app Runtime；自身为 app 时为 undefined。 */
  private readonly parentRoot?: Runtime;
  /** isolated 模式 remote scheduler 调用失败、等待重试的任务。 */
  private remoteScheduleRetries: Array<{ runtime: Runtime; job: ScheduledJob }> = [];
  /** 已经取消、但可能仍在重试队列里的 remote job id。 */
  private remoteScheduleCancellations = new Set<string>();
  readonly store: DocumentStore;
  readonly schema: SchemaInfo;
  readonly registry: FunctionRegistry;
  /** 文件存储服务（`ctx.storage` 与 dashboard 文件页共用）。 */
  readonly storage: Storage;
  /** 计划任务存储（`ctx.scheduler` 与 dashboard 计划任务页共用）。 */
  readonly scheduler: SchedulerService | D1SchedulerService;
  /** crons.ts 声明的周期任务。 */
  readonly crons: CronService | D1CronService;
  /** Deployment 快照 / 恢复。 */
  readonly snapshots: SnapshotService;
  /** 自托管 usage limits；D1 / SQLite 自动选择。 */
  readonly usageLimits: UsageLimitService;
  /** 自托管 project 元数据 / 自定义域名。 */
  readonly project: ProjectService;
  /** deployment 的公开地址；Dashboard 链接 / 集成页使用。 */
  readonly deploymentUrl?: string;
  private readonly integrationFetch: IntegrationFetch;
  private integrationQueue: IntegrationLogEvent[] = [];
  private integrationDrain?: Promise<void>;
  /** 已挂载的 Convex components（名称 -> 子 Runtime）。 */
  readonly components = new Map<string, Runtime>();
  /** convex/http.ts 导出的 httpRouter。 */
  private readonly httpRouters: HttpRouterLike[] = [];
  private readonly mutex: { run<T>(fn: () => Promise<T> | T): Promise<T> };
  private readonly schedulerMutex = new Mutex();
  /** 当前 query / mutation / action 的 running / queued 计数。 */
  private readonly concurrency: Record<ConcurrencyKind, ConcurrencyState> = {
    query: { running: 0, queued: 0 },
    mutation: { running: 0, queued: 0 },
    action: { running: 0, queued: 0 },
  };
  /** 最近一小时的并发采样，用于 Health 的 Rolling/Queued 图表。 */
  private readonly concurrencySamples: Record<ConcurrencyKind, ConcurrencySample[]> = {
    query: [],
    mutation: [],
    action: [],
  };
  /**
   * 提交监听器。
   *
   * 构造时可以传，也可以在运行时通过 `setCommitListener()` 后置注册——
   * Bun 运行时需要先建好 `SyncEngine` 才能把提交转发给它，顺序上晚于
   * Runtime 构造，因此这里不能是 `readonly`。
   */
  private onCommit?: (version: number) => void;
  private readonly onSchedule?: (runAt: number) => void;
  private readonly verifyToken?: TokenVerifier;
  /** 外部身份提供方的校验器；本地签发的 token 由 deploymentJwt 校验。 */
  private readonly externalVerifyToken?: TokenVerifier;
  /** deployment 的公开地址（含 API 前缀），作为本地 JWT 的 issuer。 */
  private readonly cloudUrlValue: string;
  private readonly jwtPrivateKey?: JsonWebKey;
  private jwtSigner?: DeploymentJwtSigner;
  private readonly modules: Record<string, unknown>;
  /** D1 全异步查询路径；SQLite 模式为 undefined。 */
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
    // 系统模块需要回调 Runtime；用 holder 打破构造顺序上的循环。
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
    // 执行日志持久化：SQLite 构造时同步恢复，D1 在 loadBackends() 异步恢复。
    this.executionLogStore = new ExecutionLogStore(
      options.sql,
      options.namespace ?? "",
      d1Backend,
    );
    if (!d1Backend) {
      this.restoreExecutionLogs(this.executionLogStore.loadSync());
    }
    // 运行时包会注入默认 StorageFactory；测试 / 嵌入式调用没有工厂时，
    // 仍按旧参数现场组合一个（SQLite 元数据 + 可选 BlobStore）。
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
    // 本地签发的 access token 必须能被同一个 deployment 验签；外部
    // provider（Clerk / OIDC）的校验器仍然优先，两者互不影响。
    this.verifyToken = (token) => this.verifyAnyToken(token);
    // 注意：不在 Runtime 里写 process.env.CONVEX_CLOUD_URL。同一个进程里
    // 可能有多个 Runtime（测试、嵌入式部署），全局赋值会让后一个覆盖前一个。
    // 生成入口会在 Runtime 创建前按自己的 deploymentUrl / prefix 初始化它。
    // D1 cron 表需要在 ready 阶段先 load，再把 crons.ts 声明同步进去。
    if (!d1Backend) this.syncCronSpecs(options.modules);
    this.collectHttpRouters(options.modules);
    runtimeHolder.runtime = this;
  }

  /** 收集模块里的 httpRouter（默认导出）。 */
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
   * 把 crons.ts 的声明同步到数据库，并校验目标函数。
   *
   * 和 Convex 一样，cron 只能调度 mutation / action；配置错误应该在启动时
   * 直接报错，而不是等到某个时间点静默失败。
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
    if (specs.length > 0) this.crons.sync(specs);
  }

  /** 共享的事务锁，组件 Runtime 需要复用。 */
  get lock(): { run<T>(fn: () => Promise<T> | T): Promise<T> } {
    return this.mutex;
  }

  /** 当前最新提交版本号。 */
  get version(): number {
    return this.store.commitTs;
  }

  /**
   * 注册提交监听器。
   *
   * 每次成功提交（mutation / dashboard 写操作）后回调提交版本号，用于把
   * 变更广播给 WebSocket 订阅者。后注册会覆盖之前的监听器。
   *
   * 为什么需要后置注册：Bun 运行时要先装配好 `SyncEngine` 才能把提交转发
   * 给它，而 `SyncEngine` 依赖 `createHttpApi`（又依赖 Runtime），存在
   * 构造顺序上的环。CF 版没有这个问题，因为 VultroDO 构造时就能闭包引用
   * `this.notifySync`。
   */
  setCommitListener(listener: (version: number) => void): void {
    this.onCommit = listener;
  }

  /**
   * 执行公开 query。HTTP 入口只允许调用公开函数。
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

  /** 执行公开 mutation。 */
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

  /** 执行公开 action。 */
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
   * 处理上传 URL：token 里记录了 namespace，路由到对应组件或 app 的存储。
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

  /** 处理下载 URL：组件文件通过 `?component=` 路由到对应 StorageService。 */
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
   * 按路径取组件 Runtime。
   *
   * 支持 `parent.child`（推荐，和 `componentPath` / Dashboard 一致），也
   * 兼容 `parent/child`，方便内部直接使用物理表前缀查找。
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

  /** 在指定组件里执行 query。 */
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

  /** 在指定组件里执行 mutation。 */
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

  /** 在指定组件里执行 action。 */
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

  /** 顶层 app Runtime；组件 runtime 通过它解析绝对函数句柄。 */
  get root(): Runtime {
    return this.parentRoot ?? this;
  }

  /** deployment 的公开地址（含 API 前缀）。 */
  get cloudUrl(): string {
    return this.cloudUrlValue;
  }

  /**
   * 本地 deployment JWT 签发器。
   *
   * 组件 Runtime 也有 `ctx.auth.signJwt`，所有组件共用顶层 Runtime 的
   * 密钥，这样客户端拿到的 token 在 app 与所有组件里都能验签。
   */
  get deploymentJwtSigner(): DeploymentJwtSigner {
    if (this.parentRoot) return this.parentRoot.deploymentJwtSigner;
    if (!this.jwtSigner) {
      this.jwtSigner = new DeploymentJwtSigner(this.jwtPrivateKey);
    }
    return this.jwtSigner;
  }

  /** 当前 deployment 的公开 JWKS（用于 `/.well-known/jwks.json`）。 */
  deploymentJwks(): Promise<JwksDocument> {
    return this.deploymentJwtSigner.jwks();
  }

  /** 当前 namespace（app 为空）。 */
  get namespace(): string {
    return this.handleNamespace;
  }

  /**
   * 解析组件的目标 runtime。
   *
   * - 普通组件引用：从当前 runtime 向下查找；
   * - 函数句柄（rootScoped）：从顶层 app 开始查找，空路径表示 app 本身。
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

  /** 是否配置了 JWT verifier。 */
  get authEnabled(): boolean {
    return this.verifyToken !== undefined;
  }

  /** 校验 Bearer token；没有配置 verifier 或 token 无效时返回 null。 */
  async authenticate(token: string | undefined): Promise<UserIdentity | null> {
    if (!token || !this.verifyToken) return null;
    try {
      return await this.verifyToken(token);
    } catch {
      return null;
    }
  }

  /**
   * 官方 dashboard 的系统 UDF 用 `componentId` 指定目标组件。
   *
   * 直接在父 Runtime 里执行会让 `ctx.db` 指向 app 的表；这里在获取事务锁
   * 之前把整个调用转发给组件 Runtime，让 getSchemas / paginatedTableDocuments
   * / addDocument 等天然使用组件的 scoped store 和独立事务。
   */
  private systemComponentTarget(
    path: string,
    args: Record<string, unknown>,
  ): Runtime | undefined {
    if (!path.startsWith("_system/")) return undefined;
    // 只有「按组件浏览/编辑数据」的系统 UDF 需要切换到组件 Runtime。
    // 文件、计划任务、cron、历史和 modules 列表由父 Runtime 聚合，
    // 父实现本身已经会读取 args.componentId，不能在这里被转发掉。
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
      // 调度：组件自己的 scheduler / registry 才能校验组件函数路径。
      "_system/frontend/scheduler",
    ]);
    if (!dataPaths.has(path.split(":")[0]!)) return undefined;
    const componentId = (args as { componentId?: unknown }).componentId;
    if (typeof componentId !== "string" || componentId === "") return undefined;
    return this.component(componentId);
  }

  /**
   * 执行 query。
   *
   * 查询必须是只读的；如果用户在 query 里调用写方法，会在
   * `Transaction.assertWritable` 处直接报错。
   */
  /**
   * 串行执行 query / mutation，并记录 running / queued 指标。
   *
   * Runtime 用 Mutex 保证事务串行；`queued` 是等待 Mutex 的请求数，
   * `running` 是已经进入事务的请求数。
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
      // Mutex 在进入回调前抛错时，排队数还没有减过。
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
   * 生成官方 `/api/app_metrics/function_concurrency` 需要的分桶序列。
   * 返回 `running` / `queued` 两组，每组按函数类型拆成多条序列。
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
      // 没有任何采样时返回空序列，让官方 / 本地 Health 继续保持空状态。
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
   * 在一个一致的只读快照里批量执行 query。
   *
   * WebSocket 广播会同时刷新一个连接的所有订阅。如果每条 query 都单独
   * 获取锁，提交可能插在两条 query 之间，客户端会看到“半个事务”的结果。
   * 这里只获取一次锁、只创建一个只读事务，保证同一批结果对应同一个版本。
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
          // 系统 UDF 的 `componentId` 需要切换到组件 Runtime。这里复用父事务
          // 的 commitTs，但读取组件自己的 scoped store，避免把组件表当成 app 表。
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
   * 执行 mutation。
   *
   * - 在互斥锁内分配提交时间戳并创建写事务；
   * - 用户函数成功结束后统一提交；
   * - 用户函数抛错时事务对象直接丢弃，数据库不会留下任何写入。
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
        // 在事务锁内按提交顺序入队 Vectorize，避免后提交的旧写入覆盖新值。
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
   * 执行 action。
   *
   * Action 不持有事务，也不保证原子性；它通过 ctx.runMutation 触发
   * 一个或多个独立事务。这与 Convex 的 action 语义一致。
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
   * 直接在一个写事务里执行回调。
   *
   * 这是测试包 `@vultro/test` 的 `t.run()` 的底层实现：
   * - 回调收到真实的 mutation ctx（含 `db` / `auth` / `runQuery` 等）；
   * - 正常返回则提交，抛错则整个事务回滚；
   * - 返回 `{ result, version }`。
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

  /** 异步扫描一张表；D1 模式直接读 D1，不经过 mirror。 */
  async scanTableAsync(tableName: string): Promise<Doc[]> {
    const table = this.store.getTable(tableName);
    return this.asyncStore
      ? await this.asyncStore.scanAsync(table)
      : this.store.scan(table);
  }

  async countDocumentsAsync(tableName: string): Promise<number> {
    return (await this.scanTableAsync(tableName)).length;
  }

  /** 导出当前 Runtime 的所有表（组件 Runtime 只导出自己的表）。 */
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

  /** 异步历史查询；D1 模式直接读取 `_vultro_history`。 */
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
   * 用快照替换当前 Runtime 的全部表。
   *
   * - 先校验所有表名和文档，再开启事务；
   * - 清空现有表后按原始 ID / _creationTime 恢复；
   * - 任何一个文档 schema 校验失败都会回滚整个事务。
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
  // Dashboard 数据访问
  // --------------------------------------------------------------------------

  /** 最近的执行日志，最新在前。 */
  getExecutionLogs(limit = 100): ExecutionLog[] {
    const count = Math.max(1, Math.min(limit, 500));
    return this.executionLogs.slice(-count).reverse();
  }

  /**
   * 聚合 app + 组件的执行日志，供官方 dashboard Logs 流使用。
   *
   * 组件日志带 `component` 字段；系统 UDF / dashboard 写操作本身不作为
   * 用户日志展示，避免 Logs 页被系统调用淹没。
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
   * 聚合最近执行日志的 usage 统计。
   *
   * 官方 dashboard 的单次调用详情直接使用 `log.usageStats`；这个汇总接口
   * 供 `/api/usage` 提供「函数调用次数 / 错误数 / 耗时 / 读写文档数」等
   * 可读指标。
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

  /** 清空 dashboard 的执行日志。 */
  clearExecutionLogs(): void {
    this.executionLogs.length = 0;
    this.executionLogStore.clear();
    this.nextLogId = 1;
  }

  /**
   * 把持久化日志合并回内存。
   *
   * 恢复时可能已经有新日志写入（例如 D1 冷启动期间），用 id 去重后按时间
   * 排序，再保留最近 500 条；`nextLogId` 取最大 id + 1，避免重启后主键冲突。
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

  /** 等待执行日志写入完成（D1 异步队列）。 */
  async flushExecutionLogs(): Promise<void> {
    await this.executionLogStore.flush();
    for (const component of this.components.values()) {
      await component.flushExecutionLogs();
    }
  }

  /**
   * 动态创建表（官方 dashboard Create Table）。
   *
   * SQLite / D1 store 各自负责持久化表号；Runtime 再把它补进自己的 schema，
   * 让 Dashboard API / snapshot / API 树能立即看到。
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

  /** 表内文档数量。 */
  countDocuments(tableName: string): number {
    return this.store.count(this.store.getTable(tableName));
  }

  /** 当前 Runtime 所有表的文档总数；D1 冷启动判断本地是否为空。 */
  documentCount(): number {
    return this.schema.order.reduce(
      (total, tableName) => total + this.countDocuments(tableName),
      0,
    );
  }

  /**
   * 读取表数据供 dashboard 展示。
   *
   * 目前实现为“扫描 + JS 过滤”。play 数据量很小，这样可以让搜索覆盖
   * 所有字段；后续可以替换成 SQL LIKE / FTS 而不影响 dashboard API。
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

  /** Dashboard 插入文档：走与 mutation 相同的事务和 schema 校验。 */
  async insertDocument(
    tableName: string,
    document: Record<string, unknown>,
  ): Promise<{ id: string; version: number }> {
    return this.dashboardWrite(`dashboard:insert:${tableName}`, async (tx, commitTs) => {
      const id = await tx.insert(tableName, document);
      return { result: { id, version: commitTs }, version: commitTs };
    });
  }

  /** Dashboard 更新文档（浅合并）。 */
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

  /** Dashboard 删除文档。 */
  async deleteDocument(tableName: string, id: string): Promise<{ version: number }> {
    return this.dashboardWrite(`dashboard:delete:${tableName}`, async (tx, commitTs) => {
      await tx.delete(tableName, id);
      return { result: { version: commitTs }, version: commitTs };
    });
  }

  /** Dashboard 清空整张表。 */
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

  /** Dashboard 可以运行 internal 函数，便于调试。 */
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

  /** Dashboard 写操作的共同事务逻辑。 */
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

  /** D1 冷启动时加载文档与内部服务。 */
  async loadBackends(): Promise<void> {
    await (this.store as unknown as { load?: () => Promise<void> }).load?.();
    // D1 store 可能在 load 时从 _vultro_tables 恢复动态表；同步到 Runtime schema。
    const storeSchema = (this.store as unknown as { schema?: SchemaInfo }).schema;
    if (storeSchema && storeSchema !== this.schema) {
      for (const table of storeSchema.tables.values()) {
        // 只同步 app 层动态表；`counter/items` 这类组件物理表属于子 Runtime。
        if (table.name.includes("/")) continue;
        if (this.schema.tables.has(table.name)) continue;
        this.schema.tables.set(table.name, table);
        this.schema.order.push(table.name);
      }
    }
    await this.storage.load();
    await this.snapshots.load();
    await (this.scheduler as unknown as { load?: () => Promise<void> }).load?.();
    await (this.crons as unknown as { load?: () => Promise<void> }).load?.();
    await this.usageLimits.load();
    await this.project.load();
    this.restoreExecutionLogs(await this.executionLogStore.load());
    await this.syncVectorizeAll();
    if (this.store && (this as unknown as { crons: { load?: unknown } }).crons.load) {
      this.syncCronSpecs(this.modules);
      await (this.crons as unknown as { flush?: () => Promise<void> }).flush?.();
    }
    for (const component of this.components.values()) {
      await component.loadBackends();
    }
  }

  /** 等待 D1 文档 / scheduler / cron / storage / snapshot 写入完成。 */
  async flushBackends(): Promise<void> {
    await this.flushStore();
    await this.storage.flush();
    await this.snapshots.flush();
    await (this.scheduler as unknown as { flush?: () => Promise<void> }).flush?.();
    await (this.crons as unknown as { flush?: () => Promise<void> }).flush?.();
    await this.usageLimits.flush();
    await this.project.flush();
    await this.executionLogStore.flush();
    for (const component of this.components.values()) {
      await component.flushBackends();
    }
  }

  /** D1 直连 store 的写入是异步的；提交后等待批量写入完成。 */
  private async flushStore(): Promise<void> {
    const store = this.store as unknown as { flush?: () => Promise<void> };
    if (typeof store.flush === "function") await store.flush();
  }

  /** 从 Transaction 读取本次事务的读写统计，映射成官方 UsageStats。 */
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

  /** 把参数转成 dashboard 可展示的字符串；编码失败时不影响调用。 */
  private argsForLog(args: Record<string, unknown>): string[] {
    try {
      return [JSON.stringify(convexToJson(args))];
    } catch {
      return [];
    }
  }

  /** 返回值的近似字节数；循环引用等异常值回退为 0。 */
  private resultBytes(value: unknown): number {
    try {
      return JSON.stringify(convexToJson(value)).length;
    } catch {
      return 0;
    }
  }

  /** captureConsole 在抛错时把日志挂到 error 上，这里取回来。 */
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
    // 先写内存再持久化：即使存储失败，Dashboard 仍能立即看到本次调用。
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

  /** 测试 / 优雅停机时等待所有集成投递完成。 */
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
  // 事务内部的嵌套调用
  // --------------------------------------------------------------------------

  /**
   * mutation 内部调用 query：复用同一个事务，因此能看到未提交的写入。
   * 不重新获取互斥锁，避免死锁。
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
    // 嵌套 query 的 `ctx.meta.getFunctionName()` 应该返回它自己的路径，
    // 而不是调用者的路径。
    return this.executeQueryHandler(fn, tx, decodedArgs, fn.path, identity);
  }

  /**
   * 为另一个 runtime（组件 / app）创建事务视图。
   *
   * overlay 与 writes 与调用方共享，因此组件写入会随顶层 mutation 一起
   * 提交或回滚；只是表名解析换成目标 runtime 的 scoped store。
   */
  private forkTransaction(
    tx: Transaction | D1AsyncTransaction,
    target: Runtime,
    readOnly: boolean,
  ): Transaction | D1AsyncTransaction {
    // 写事务必须复制一层 overlay / writes：子 mutation 失败时直接丢弃
    // 自己的副本即可，不会碰到父事务或并发兄弟的已成功写入。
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
   * 在已持有事务锁的上下文里读取组件数据。
   *
   * 复用调用方事务的 overlay / writes，保证「先写组件再读」能看到未提交
   * 数据；不能再调用 public `runQuery`，否则会重复获取同一把锁而死锁。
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
   * 在父 mutation 持有锁时执行组件 mutation。
   *
   * 组件写入进入父事务共享的 overlay / writes，由父 mutation 统一 commit；
   * 父事务抛错时组件写入自然回滚。scheduler / storage 副作用也共享同一个
   * effects，提交后由对应 owner runtime 应用。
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
    // 每个子 mutation 拥有独立的写入副本和 effects；成功后才合并回父事务，
    // 失败直接丢弃。这样并发兄弟不会互相覆盖回滚，父事务也能保持原子提交。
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

      // 只把子事务真正修改过的条目合并回父事务；继承来的旧值不能覆盖
      // 并发兄弟写入的新值。子事务显式删除的条目也要传播删除。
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
      // 组件可能配置了自己的 Vectorize index；提交后需要由它同步，
      // 不能只依赖顶层 runtime 的配置。
      if (target.vectorizeIndex) effects.vectorizeRuntimes.add(target);
      return result;
    } finally {
      // 即使子 mutation 抛错，失败前已发生的读写也要计入执行日志。
      tx.mergeUsage(childTx);
    }
  }

  /**
   * mutation 内部调用 mutation：共享事务，最终一起提交。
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
  // 执行器细节
  // --------------------------------------------------------------------------

  /** 创建只读事务；D1 模式返回全异步事务。 */
  private createReadTransaction(
    commitTs = this.store.commitTs,
  ): Transaction | D1AsyncTransaction {
    return this.asyncStore
      ? new D1AsyncTransaction(this.asyncStore, commitTs, true)
      : new Transaction(this.store, commitTs, true);
  }

  /** 创建写事务；D1 模式返回全异步事务。 */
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

  /** 供 `v.id(tableName)` 校验使用：把表名解析成稳定表号。 */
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
    // `v.any()` 是最常见的返回类型；跳过它避免无意义的遍历。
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
  // Context 构造
  // --------------------------------------------------------------------------

  /**
   * query 上下文。
   *
   * query 只能读取 storage 元数据/URL；scheduler 完全不可用，
   * 避免在只读函数里产生副作用。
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
      // Convex 的 query ctx 没有 runMutation，这里显式报错，帮助用户尽早发现问题。
      runMutation: () => {
        throw new Error("Mutations cannot be called from a query");
      },
      meta: {
        getFunctionName: () => callerPath,
        // 官方组件（workflow 的 workflowMutation）通过它拿当前函数名。
        getFunctionMetadata: async () => ({ name: callerPath }),
        // batch-worker 用它给队列批次打快照时间戳。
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
   * mutation 上下文。
   *
   * schedule / cancel 先收集到 `effects`，事务提交后再落库；storage 写操作
   * 直接生效（文件存储独立于文档事务，和 Convex 的语义接近）。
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
        // 所有嵌套 mutation 都走子事务副本；成功才合并写入与副作用。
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
      // 传 effects：`ctx.storage.delete` 延迟到事务提交后执行。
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

  /** action 上下文：没有事务，storage / scheduler 都直接生效。 */
  private createActionContext(
    path: string,
    _args: Record<string, unknown>,
    identity?: unknown,
  ) {
    return {
      // Action 不能直接访问数据库，只能通过 runQuery / runMutation 间接访问。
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
      // Convex 的 vectorSearch 位于 ActionCtx；每次调用创建一个只读快照。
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
   * `ctx.storage` 适配器。
   *
   * `mode = "read"` 用于 query：只允许 getUrl / getMetadata；其余方法抛错。
   */
  private createStorageContext(mode: "read" | "write", effects?: MutationEffects) {
    const writable = mode === "write";
    const deny = () => {
      throw new Error("ctx.storage writes are not allowed in queries");
    };
    const remote = this.remoteStorage;
    return {
      /** 读取文件内容；不存在返回 null。与 Convex 一样返回 Blob。 */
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
            // 在 mutation 里（有 effects）延迟到提交后删，避免回滚后元数据
            // 还在但字节已丢；action 没有事务，直接删即可。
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

  /** query 里禁止调度。 */
  private createQueryScheduler() {
    const fail = () => {
      throw new Error("ctx.scheduler is not available in queries");
    };
    return { runAfter: fail, runAt: fail, cancel: fail };
  }

  /**
   * mutation 的 scheduler：把任务放进事务副作用，提交后统一落库。
   *
   * `runAfter` / `runAt` 会立即校验函数类型与参数，错误在 mutation 阶段
   * 就能暴露，而不是等到未来执行时才失败。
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
        // isolated 模式的 remote scheduler 也要延迟到事务提交后再落库；
        // 否则外层 mutation 回滚时会出现「文档没了但任务还在」。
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

  /** action 的 scheduler：没有事务，直接落库并设置 alarm。 */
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

  /** 校验被调度的函数，并构造待落库的任务。 */
  private buildScheduledJob(
    reference: unknown,
    args: Record<string, unknown> | undefined,
    runAt: number,
  ): ScheduledJob {
    const resolved = resolveFunctionReference(reference);
    let target: Runtime = this;
    let storedPath = resolved.path;
    if (resolved.componentPath || resolved.rootScoped) {
      // 组件函数 / 函数句柄：统一存成绝对句柄，执行时再从 root 解析。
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

  /** 供 isolated 数据服务调用的按路径调度入口。 */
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

  /** mutation 提交后应用 scheduler 副作用。 */
  private async applyEffects(effects: MutationEffects): Promise<void> {
    // 文件字节的删除放在最前面：它独立于事务，失败也不应阻止 schedule / cancel。
    for (const effect of effects.storageDeletes) {
      try {
        if (effect.runtime.remoteStorage) {
          await effect.runtime.remoteStorage.delete(effect.id);
        } else {
          await effect.runtime.storage.delete(effect.id);
        }
      } catch (error) {
        // 事务已提交，字节删不掉只会留下孤儿文件，不影响可见数据。
        effect.runtime.recordExecution({
          path: "storage:delete",
          kind: "dashboard",
          status: "error",
          durationMs: 0,
          error: messageOf(error),
        });
      }
    }

    // 按 onSchedule 回调聚合最早时间：app 与组件共享同一个 deployment
    // alarm 时，后设置的较晚时间不能覆盖更早的任务。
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
            // 文档事务已经提交；保留 stable job id，稍后重试 remote scheduler。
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
        // 事务已经提交；这里只能记录错误，不能把 mutation 判为失败。
        effect.runtime.recordExecution({
          path: `scheduler:${effect.job.path}`,
          kind: "dashboard",
          status: "error",
          durationMs: 0,
          error: messageOf(error),
        });
      }
    }

    // 先 insert 再 cancel：同一个 mutation 里「先 schedule 后 cancel」是合法用法，
    // 如果反过来处理，cancel 会找不到刚创建的任务。
    for (const effect of effects.cancels) {
      try {
        if (effect.runtime.remoteScheduler) {
          await effect.runtime.remoteScheduler.cancel(effect.id);
          // 如果这个 job 还在失败重试队列里，保留取消状态，避免重试后复活。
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

    // 每个 onSchedule 回调只设置一次 alarm，取最早的时间。
    for (const [callback, runAt] of earliestByCallback) {
      try {
        callback(runAt);
      } catch (error) {
        // 任务已经落库；alarm 设置失败不能把已提交的 mutation 判为失败。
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
   * 重试提交后失败的 remote scheduler 调用。
   *
   * 使用同一个稳定 job id，服务端 insert 是幂等的；即使首次 RPC 实际成功但
   * 响应丢失，重试也不会产生重复任务。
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
  // HTTP actions（convex/http.ts）
  // --------------------------------------------------------------------------

  /**
   * 查找 HTTP action。
   *
   * 单 Worker 部署里 SPA / API 已经占用了根路径，因此自定义 HTTP 路由同时
   * 支持两种访问方式：
   * - 路由本身能到达 Worker 时（例如独立 site worker）直接匹配；
   * - 在 play 这类单 Worker 应用中通过 `/_http<path>` 访问。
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
          // 某个 router 解析失败不影响其它 router。
        }
      }
    }
    return null;
  }

  /** 执行一条 HTTP action，并把返回值规范化为 Response。 */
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
      // HEAD 复用 GET handler，但按 HTTP 语义去掉响应体。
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

  /** Dashboard / 诊断：列出所有 HTTP 路由。 */
  listHttpRoutes(): Array<{ path: string; method: string }> {
    return this.httpRouters.flatMap((router) =>
      router.getRoutes().map(([path, method]) => ({ path, method })),
    );
  }

  // --------------------------------------------------------------------------
  // 计划任务执行
  // --------------------------------------------------------------------------

  /** 最近一个待执行任务的时间（任务 / cron / 组件），供 DO 恢复 alarm。 */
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

  /** Dashboard 计划任务列表。 */
  listScheduledJobs(
    options: Parameters<SchedulerService["list"]>[0] = {},
  ): ReturnType<SchedulerService["list"]> {
    return this.scheduler.list(options);
  }

  /** Dashboard cron 列表。 */
  listCrons(): CronJob[] {
    return this.crons.list();
  }

  /**
   * 聚合 app + 所有组件的计划任务。
   *
   * 组件任务带 `component` 字段，Dashboard 和系统 UDF 用它展示/过滤。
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

  /** 按 id 找到任务所在的 Runtime（app 或组件）。 */
  private findScheduledJobRuntime(id: string): Runtime | undefined {
    if (this.scheduler.get(id)) return this;
    for (const component of this.components.values()) {
      const found = component.findScheduledJobRuntime(id);
      if (found) return found;
    }
    return undefined;
  }

  /** 取消任务（自动路由到组件）。 */
  async cancelScheduledJob(id: string): Promise<boolean> {
    const target = this.findScheduledJobRuntime(id);
    if (!target) return false;
    const cancelled = target.scheduler.cancel(id);
    await target.flushBackends();
    return cancelled;
  }

  /** 删除任务（自动路由到组件）。 */
  async removeScheduledJob(id: string): Promise<boolean> {
    const target = this.findScheduledJobRuntime(id);
    if (!target) return false;
    const removed = target.scheduler.remove(id);
    await target.flushBackends();
    return removed;
  }

  /**
   * 执行所有到点的任务。
   *
   * Durable Object 的 `alarm()` 与测试都调用这个入口。返回执行数量和下一个
   * 待执行时间，方便调用方重新设置 alarm。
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

      // 组件有独立的 scheduler namespace，逐个运行它们自己的到期任务。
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

  /** Dashboard 上「立即执行」一个 pending 任务。 */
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

  /** 外部 Vectorize 中一个向量索引的稳定前缀。 */
  private vectorizeKey(table: TableInfo, index: VectorIndexInfo): string {
    return `${table.name}/${index.name}`;
  }

  /** Vectorize 向量 ID：表 / 索引 / 文档 ID，避免不同索引互相覆盖。 */
  private vectorizeId(table: TableInfo, index: VectorIndexInfo, docId: string): string {
    return `${this.vectorizeKey(table, index)}:${docId}`;
  }

  /** 从 Vectorize metadata 中恢复文档 ID。 */
  private vectorizeDocId(
    table: TableInfo,
    index: VectorIndexInfo,
    id: string,
  ): string | null {
    const prefix = `${this.vectorizeKey(table, index)}:`;
    return id.startsWith(prefix) ? id.slice(prefix.length) : null;
  }

  /** filterFields 中可写入 Vectorize metadata 的简单值。 */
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
   * 把 `q.eq(...)` 表达式翻译成 Vectorize metadata filter。
   *
   * 目前只支持 eq 与 and；遇到 or/not/范围比较时返回 null，调用方回退到
   * 本地向量索引，保证语义正确而不是悄悄丢过滤条件。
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

  /** 把 mutation 写入同步到外部 Vectorize；失败只记日志，不阻塞业务事务。 */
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
   * 启动时把已有文档全量同步到 Vectorize。
   *
   * 这是外部索引的首次填充 / 修复路径；之后每次 mutation 只增量 upsert /
   * delete。向量索引不改变时重复 upsert 是幂等的。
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

  /** 等待所有 Vectorize 增量写入完成。 */
  async flushVectorize(): Promise<void> {
    await this.vectorizePending;
    for (const component of this.components.values()) {
      await component.flushVectorize();
    }
  }

  /**
   * Dashboard / Custom Query 使用的向量搜索入口。
   *
   * 系统 UDF 本身已经在 Mutex 内，这里直接创建只读事务读取真实向量索引，
   * 不再走 guest 侧的全表 cosine 近似。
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
   * 实现 `ctx.vectorSearch(table, index, { vector, limit, filter })`。
   *
   * 默认读取本地持久化向量索引；没有索引元数据时回退到文档扫描。
   * 返回 Convex 形状的 `{ _id, _score }`，按 cosine similarity 降序。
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

    // 配置了外部 Vectorize 时优先使用它；filter 无法翻译成 Vectorize
    // metadata filter 时回退到本地索引，避免语义变化。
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
   * `ctx.db.system.get("_scheduled_functions", id)` 兼容层。
   *
   * 官方 batch-worker / workpool 用系统表判断循环任务是否仍处于 pending，
   * 并据此决定是否需要重新调度。Vultro 的任务存在
   * `_vultro_scheduled_jobs`，这里转换成 Convex 的 `_scheduled_functions`
   * 文档形状（至少包含 batch-worker 依赖的 `state.kind` 与 `scheduledTime`）。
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
        // 官方组件（workpool）用它给文档写入 commit 时间戳。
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
      // 官方组件（workpool）用它给文档写入 commit 时间戳。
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

    // 同时支持 Convex 新版 `patch(id, patch)` 与旧版 `patch(table, id, patch)`。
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
      // 生产 HTTP 路径目前不做 JWT 验签，默认返回 null；
      // 测试包 / 自定义调用方可以通过 RunOptions.identity 注入身份。
      getUserIdentity: async () => identity ?? null,
      /**
       * 用 deployment 自己的密钥签发短期 access token。
       *
       * Convex Auth v2 在 component mutation 里调用它；issuer 按调用方
       * 是否位于组件里自动区分：app 是 deployment 地址，组件是
       * `<cloudUrl>/components/<组件路径>`。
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
   * 依次尝试外部 provider 与本地 deployment 校验器。
   *
   * 外部校验器失败（返回 null）不应阻止本地 token；两边都失败才是无效
   * token，由 HTTP 层返回 401。
   */
  private async verifyAnyToken(token: string): Promise<UserIdentity | null> {
    if (this.externalVerifyToken) {
      try {
        const external = await this.externalVerifyToken(token);
        if (external) return external;
      } catch {
        // 继续尝试本地校验器。
      }
    }
    const local = await this.deploymentJwtSigner.verify(token);
    if (!local) return null;
    return identityFromPayload(local.payload);
  }
}

/** 供测试或上层工具使用的文档/校验器类型别名。 */
export type { Doc, AnyValidator, SchemaInfo };

/** 判断一个值是否看起来像 Convex validator（供上层做参数检查）。 */
export function looksLikeValidator(value: unknown): value is AnyValidator {
  return isValidator(value);
}

/** 重新导出文档校验函数，方便单元测试直接验证 schema。 */
export { validateDocument };

/**
 * Convex `ctx.meta.getTransactionMetrics()` 的最小兼容实现。
 *
 * 官方 workflow / workpool 只在清理大批量数据时用它判断是否要继续分批。
 * Vultro 的事务没有硬性配额，返回全部“非常充足”的额度即可。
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

/** 把未知错误转成可读消息。 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 安全读取环境变量；Workers / 测试环境可能没有 `process`。 */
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
 * 决定 deployment 的公开地址。
 *
 * 优先级：显式 `cloudUrl` → `CONVEX_CLOUD_URL` → `VULTRO_DEPLOYMENT_URL`
 * → `deploymentUrl` → `http://localhost`。除显式 `cloudUrl` 和
 * `CONVEX_CLOUD_URL`（用户已经写全）外，其余来源都补上 API 前缀，
 * 因为 Convex Auth 的 issuer / JWKS 必须和客户端实际访问的地址一致。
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

/** 把 Custom Query 传来的过滤 clause 转成核心 FilterBuilder 表达式。 */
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
