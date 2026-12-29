/**
 * ============================================================================
 * 引擎：函数注册表 + 执行 + 版本广播
 * ============================================================================
 *
 * 平台无关的分层：
 *
 * - 本文件只认识 `SqlDatabase` / `KeyValueStore` 两个接口（由 Nitro 注入）；
 * - 所有 query / mutation / action 都在这里执行；
 * - 每次成功提交递增版本号，并通知同步层（WebSocket 订阅）重新计算查询。
 *
 * 写入并发用一个 Promise 队列串行化：单实例内不会出现两个 mutation 同时
 * 拿到同一份数据；跨实例（多副本 / 多区域）的一致性不在 MVP 范围内，
 * 文档里会明确说明。
 */

import { randomBytes } from "node:crypto";
import {
  type ActionContext,
  createActionContext,
  createMutationContext,
  createQueryContext,
  type FunctionReferenceLike,
  type HttpActionContext,
  type KeyValueStore,
  type MutationContext,
  resolveFunctionReference,
  type SchedulerApi,
  StorageService,
} from "./context.ts";
import { createConvexAuth, type ConvexAuthOptions } from "./convex-auth.ts";
import { computeNextRun, type CronSchedule, readCronSpecs } from "./crons.ts";
import {
  createPendingState,
  DatabaseReader,
  DatabaseWriter,
  DocumentQuery,
  type PendingState,
} from "./database.ts";
import {
  stringifyFunctionHandle,
  withFunctionHandles,
} from "./function-handles.ts";
import {
  type FunctionDefinition,
  type FunctionKind,
  isFunctionDefinition,
} from "./functions.ts";
import {
  type CronRunRecord,
  type ExecutionCaller,
  type ExecutionMeta,
  type ExecutionResources,
  type VultroPlatform,
} from "./platform.ts";
import {
  defineSchema,
  defineTable,
  normalizeSchema,
  type SchemaInfo,
} from "./schema.ts";
import {
  type CommitStatement,
  DocumentStore,
  type ConvexDocument,
  type SqlDatabase,
} from "./store.ts";
import { createSystemModules } from "./system.ts";
import { validateArgs, validateReturns } from "./validation.ts";
import { convexToJson, jsonToConvex, v } from "./values.ts";

// 官方 Workflow 临时替换 Date；引擎调度和提交必须始终使用真实时钟。
const wallNow = Date.now.bind(Date);

const scheduledTable = "_scheduled_functions";
const schedulerSchema = normalizeSchema(
  defineSchema({
    [scheduledTable]: defineTable(
      v.object({ _creationTime: v.number(), scheduledTime: v.number() }),
    )
      .index("by_creation_time", ["_creationTime"])
      .index("by_scheduled_time", ["scheduledTime"]),
  }),
);

/**
 * 函数注册表类型。
 *
 * 生成的 `convex/_generated/api.ts` 会通过模块增强写入：
 *
 * ```ts
 * declare module "@flat/core" {
 *   interface ConvexRegistry {
 *     "todos:list": { args: {}; returns: Todo[] };
 *   }
 * }
 * ```
 *
 * 这样 `engine.runQuery("todos:list", {})` 就能推断参数与返回值。
 */
export interface ConvexRegistry {}

/** 已注册的函数路径（字符串字面量联合）。 */
export type RegistryPath = keyof ConvexRegistry & string;
/** 某个函数的参数类型。 */
export type RegistryArgs<P extends RegistryPath> = ConvexRegistry[P] extends {
  args: infer A;
}
  ? A
  : Record<string, unknown>;
/** 某个函数的返回类型。 */
export type RegistryReturns<P extends RegistryPath> =
  ConvexRegistry[P] extends { returns: infer R } ? R : unknown;

/** 把 `"convex"` / `"/convex/"` 归一化成 `"/convex"`；空值 → `""`。 */
export function normalizePathPrefix(prefix: string | undefined): string {
  const trimmed = (prefix ?? "").trim().replace(/^\/+|\/+$/g, "");
  return trimmed ? `/${trimmed}` : "";
}

/** dashboard「集成」配置（内存实现，重启后重置）。 */
export interface IntegrationConfig {
  kind: string;
  name: string;
  config?: Record<string, string>;
  configuredAt: number;
}

/** dashboard 的 Usage Limits 配置（内存实现，重启后重置）。 */
export interface UsageLimit {
  id: string;
  metric: string;
  window: "month" | "day";
  limitType: "warning" | "disable";
  limit: number;
  enabled: boolean;
}

/** 一次函数执行的指标记录（供 dashboard 的 app_metrics 使用）。 */
export interface ExecutionMetric {
  path: string;
  kind: "query" | "mutation" | "action";
  /** 开始时间（epoch ms）。 */
  at: number;
  /** 结束时间；旧 DO 表没有该列，读取历史指标时可能为空。 */
  finishedAt?: number;
  durationMs: number;
  status: "success" | "error";
  /** 错误摘要；只用于日志详情，不参与业务逻辑。 */
  error?: string;
  /** Request / Execution 上下文；旧指标没有该字段。 */
  meta?: ExecutionMeta;
  /** 资源计数；暂时只填 cpuTimeMs / returnBytes，其余由平台 adapter 补。 */
  resources?: ExecutionResources;
  /** HTTP action 的响应状态码。 */
  statusCode?: number;
}

/** 注册表里的一项。 */
export interface RegisteredFunction {
  /** 完整路径，例如 `messages:list`。 */
  path: string;
  /** 模块名（文件路径去掉扩展名），例如 `messages` 或 `dir/messages`。 */
  module: string;
  /** 模块里的导出名，例如 `list`。 */
  name: string;
  definition: FunctionDefinition;
}

/** 单次执行的可选项。 */
export interface RunOptions {
  /** 已认证身份；`ctx.auth.getUserIdentity()` 返回它。 */
  identity?: unknown;
  /** 是否允许调用 internal* 函数（服务端内部调用）。 */
  allowInternal?: boolean;
  /** 目标组件路径；不传表示根应用。 */
  componentPath?: string;
  /** 传入 false 时，不允许客户端直接调用组件的公开或内部 UDF。 */
  allowComponentAccess?: boolean;
  /** 父执行上下文；嵌套调用时由 action 上下文传入。 */
  meta?: ExecutionMeta;
  /** 顶层调用来源；嵌套调用会自动变成 nested。 */
  caller?: ExecutionCaller;
  /** 批量执行时共享的 requestId；顶层单次调用不传会自动生成。 */
  requestId?: string;
}

/** 执行结果。 */
export interface MutationResult {
  value: unknown;
  version: number;
}

/** 引擎配置。 */
export interface EngineOptions {
  /** 异步 SQL（Nitro 的 `useDatabase()`）。 */
  database: SqlDatabase;
  /** KV（Nitro 的 `useKV()`），用于文件字节与上传 token。 */
  kv: KeyValueStore;
  /** `defineSchema()` 的返回值。 */
  schema?: unknown;
  /** 模块表：`{ messages: import * as messages }`。 */
  modules: Record<string, Record<string, unknown>>;
  /** 部署公开地址，用于 `ctx.storage` 返回绝对 URL。 */
  deploymentUrl?: string;
  /** API 挂载前缀（例如 `/convex`）；storage URL 会带上它。 */
  prefix?: string;
  /** 管理 token；预留给 `_system` / dashboard。 */
  adminToken?: string;
  /** 可选的官方 Auth 组件签名配置。 */
  convexAuth?: ConvexAuthOptions;
  /** `convex/http.ts` 默认导出的 httpRouter 列表；通过 `/_http<path>` 分发。 */
  httpRouters?: unknown[];
  /** `convex/crons.ts` 默认导出的 `cronJobs()` 对象。 */
  crons?: unknown;
  /** `convex/convex.config.ts` 挂载的组件（可嵌套）。 */
  components?: Record<string, ComponentDefinitionInput>;
  /** 平台能力（遥测 / 身份 / 资源）；由 backend 在启动时注入。 */
  platform?: VultroPlatform;
  /**
   * 首次启动时写入 DO 环境变量的默认值。
   *
   * 托管平台把项目默认变量 + 部署变量注入 WfP；引擎启动时如果
   * `_convex_env_vars` 还是空的，就用这些值初始化，之后以 DO 表为准。
   */
  initialEnvVars?: Array<{ name: string; value: string }>;
  /**
   * 定时任务驱动（默认 `setTimeout`）。
   *
   * Cloudflare Durable Object 用 `storage.setAlarm` 实现：进程被回收后
   * 平台仍会在到点时唤醒 DO 调用 `runDueJobs()`。
   */
  timer?: JobTimer;
}

/** 平台定时器；只负责在指定时间调用一次引擎的 tick。 */
export interface JobTimer {
  /** 在 `at`（epoch ms）触发；重复调用应覆盖上一个。 */
  schedule(at: number): void | Promise<void>;
  /** 取消当前定时（没有时忽略）。 */
  clear(): void;
}

/**
 * 一个组件的运行时输入。
 *
 * 组件有自己的 schema / 函数模块 / 子组件，但共享同一个 SQL 库、事务锁与
 * 提交版本；表名在物理层加上 `<组件路径>/` 前缀实现隔离。
 */
export interface ComponentDefinitionInput {
  /** 该组件的函数模块（已 import 的命名空间）。 */
  modules: Record<string, Record<string, unknown>>;
  /** 该组件的 schema（`defineSchema()` 的返回值）。 */
  schema?: unknown;
  /** 子组件。 */
  components?: Record<string, ComponentDefinitionInput>;
}

/** 引擎里的一个命名空间（根应用或某个组件）。 */
interface EngineTarget {
  /** 组件路径（`counter` / `counter.notes`）；根应用为 `""`。 */
  path: string;
  /** 物理表前缀（`counter` / `counter/notes`）；根应用为 `""`。 */
  prefix: string;
  schema: SchemaInfo;
  registry: Map<string, RegisteredFunction>;
}

/** `/api/query-batch` 里的单条查询。 */
export interface BatchQuery {
  id: number;
  path: string;
  args: unknown[];
  /** 组件路径；官方客户端订阅组件函数时会带。 */
  componentPath?: string;
}

/** 命中一条 HTTP action 路由的结果（形状与官方 httpRouter.lookup 对齐）。 */
export interface HttpActionMatch {
  /** httpAction 本体，或带 `handler` 字段的对象。 */
  handler: unknown;
  method: string;
  /** 路由声明本身的路径（含 `*` 前缀通配），用于日志 / 指标。 */
  routePath: string;
  /** 实际用于执行 handler 的 request path（已去掉 `/_http` 前缀）。 */
  requestPath: string;
}

/** mutation 事务内暂存的 scheduler 操作（提交后统一落库）。 */
type PendingScheduledJob =
  | {
      type: "schedule";
      id: string;
      path: string;
      kind: string;
      args: string;
      runAt: number;
      componentPath: string;
    }
  | { type: "cancel"; id: string };

/** 持久化任务表里的一行。 */
interface ScheduledJobRow {
  id: string;
  path: string;
  kind: string;
  args: string;
  run_at: number;
  status: string;
  created_at: number;
  component_path: string | null;
  error: string | null;
}

/** 持久化 cron 表里的一行。 */
interface CronRow {
  name: string;
  path: string;
  args: string;
  schedule: string;
  next_run: number;
}

const JOBS_TABLE = "_convex_jobs";
const CRONS_TABLE = "_convex_crons";
/** cron 每次执行的记录；控制台用来看最近运行结果。 */
const CRON_RUNS_TABLE = "_convex_cron_runs";
/** 函数执行指标（dashboard 的 Logs / Health）；持久化后重启 / DO 驱逐不会丢。 */
const METRICS_TABLE = "_convex_metrics";
const METRICS_LIMIT = 5000;
/** 部署环境变量；dashboard 读写，函数通过 process.env 读取。 */
const ENV_TABLE = "_convex_env_vars";
/** 只保留最近 500 条运行记录，避免表无限增长。 */
const CRON_RUN_LIMIT = 500;
/** setTimeout 能接受的最大延迟（约 24.8 天）。 */
const MAX_TIMER_DELAY = 2_147_483_647;

/** dashboard 的 Scheduled Functions 行。 */
export interface ScheduledJobInfo {
  id: string;
  path: string;
  kind: string;
  args: string;
  runAt: number;
  status: string;
  createdAt: number;
  componentPath: string;
  error: string | null;
}

/** dashboard 的 Cron Jobs 行。 */
export interface CronJobInfo {
  name: string;
  path: string;
  args: string;
  schedule: string;
  nextRun: number;
  lastRun: number | null;
  lastError: string | null;
}

/** dashboard 的 Cron Job 运行记录。 */
export interface CronRunInfo {
  id: string;
  name: string;
  path: string;
  startedAt: number;
  finishedAt: number;
  status: "success" | "error";
  error: string | null;
}

/** 引擎。 */
export class Engine {
  readonly registry = new Map<string, RegisteredFunction>();
  readonly schema: SchemaInfo;
  readonly storage: StorageService;
  readonly adminToken?: string;
  /** 已加载的 Auth 组件会话服务；不配置时不会签发 JWT。 */
  convexAuth?: Awaited<ReturnType<typeof createConvexAuth>>;
  /** 平台能力；不传时只用 DO 兼容指标，不写 Analytics Engine。 */
  private readonly platform?: VultroPlatform;
  /** 部署公开地址（dashboard 的 convexCloudUrl / storage URL 使用）。 */
  readonly deploymentUrl?: string;
  /** API 挂载前缀；storage URL 与 dashboard 链接都包含它。 */
  readonly prefix: string;

  private readonly store: DocumentStore;
  private readonly database: SqlDatabase;
  /** 最近若干次执行的指标；dashboard 的 app_metrics 端点聚合它。 */
  private metrics: ExecutionMetric[] = [];
  /** 当前部署的环境变量；注入 process.env 供函数读取。 */
  private envVars = new Map<string, string>();
  /** 注入前 process.env 的原值，删除变量时恢复。 */
  private readonly envOriginals = new Map<string, string | undefined>();
  /** 首次启动的默认环境变量；表为空时写入。 */
  private readonly initialEnvVars: Array<{ name: string; value: string }>;
  private readonly modules: Record<string, Record<string, unknown>>;
  private readonly componentInputs: Record<string, ComponentDefinitionInput>;
  /** 组件路径 → 命名空间；根应用用空串（`this.registry` / `this.schema` 仍是根）。 */
  private readonly targets = new Map<string, EngineTarget>();
  private readonly httpRouters: unknown[];
  private readonly crons: unknown;
  private readonly timerDriver?: JobTimer;
  private versionValue = 0;
  private writeQueue: Promise<unknown> = Promise.resolve();
  private readonly commitListeners = new Set<(version: number) => void>();
  /** dashboard「用量限制」的配置（进程内存储；多副本 / 重启会重置）。 */
  private readonly usageLimits = new Map<string, UsageLimit>();
  /** dashboard「集成」的配置（进程内存储；不真正投递日志）。 */
  private readonly integrations = new Map<string, IntegrationConfig>();
  /** 下一次待执行任务的时间；`undefined` 表示当前没有定时器。 */
  private jobTimerAt: number | undefined;
  private jobTimer: ReturnType<typeof setTimeout> | undefined;
  /** 防止上一轮 tick 还没结束又开始下一轮。 */
  private jobsRunning = false;
  private closed = false;

  private constructor(options: EngineOptions) {
    this.schema = normalizeSchema(options.schema);
    this.database = options.database;
    this.platform = options.platform;
    this.store = new DocumentStore(options.database, this.schema);
    this.modules = options.modules;
    this.componentInputs = options.components ?? {};
    this.httpRouters = options.httpRouters ?? [];
    this.crons = options.crons;
    this.timerDriver = options.timer;
    this.prefix = normalizePathPrefix(options.prefix);
    this.storage = new StorageService(options.kv, {
      ...(options.deploymentUrl
        ? { deploymentUrl: options.deploymentUrl }
        : {}),
      prefix: this.prefix,
    });
    this.adminToken = options.adminToken;
    this.deploymentUrl = options.deploymentUrl;
    this.initialEnvVars = options.initialEnvVars ?? [];
    this.buildRegistry();
    this.buildComponents(this.componentInputs);
  }

  /** 创建并初始化引擎（建表 + 读取当前版本 + 恢复定时任务）。 */
  static async create(options: EngineOptions): Promise<Engine> {
    const engine = new Engine(options);
    if (options.convexAuth)
      engine.convexAuth = await createConvexAuth(options.convexAuth);
    await engine.store.initialize();
    engine.versionValue = await engine.store.readVersion();
    // dashboard 兼容层的系统 UDF；在用户模块注册之后合并。
    engine.installSystemModules();
    await engine.initializeJobStore();
    await engine.loadMetrics();
    await engine.loadEnvVars();
    await engine.syncCrons();
    // 进程重启后把持久化的任务重新挂到定时器上。
    await engine.refreshJobTimer();
    return engine;
  }

  /** 注册 `_system/frontend/*` 系统函数。 */
  private installSystemModules(): void {
    const modules = createSystemModules(() => this);
    for (const [moduleName, namespace] of Object.entries(modules)) {
      for (const [exportName, value] of Object.entries(namespace)) {
        if (!isFunctionDefinition(value)) continue;
        const path = `${moduleName}:${exportName}`;
        this.registry.set(path, {
          path,
          module: moduleName,
          name: exportName,
          definition: value,
        });
      }
    }
  }

  /** 最近一次执行指标的快照（dashboard 的 app_metrics 使用）。 */
  get databaseStorageBytes(): number | undefined {
    return this.database.storageBytes;
  }

  metricsLogs(): ExecutionMetric[] {
    return [...this.metrics];
  }

  // --------------------------------------------------------------------------
  // 环境变量
  // --------------------------------------------------------------------------

  /** 列出部署环境变量（按名称排序）。 */
  async listEnvVars(): Promise<Array<{ name: string; value: string }>> {
    const rows = await this.database
      .prepare(`SELECT name, value FROM ${ENV_TABLE} ORDER BY name`)
      .all<{ name: string; value: string }>();
    return rows.map((row) => ({ name: row.name, value: row.value }));
  }

  /**
   * 整体替换环境变量。
   *
   * 变量名限制为 shell / POSIX 常见形式，避免写出 `process.env` 无法访问的键。
   * 写入后立即注入 `process.env`；函数在 handler 内读取时能看到新值。
   */
  async setEnvVars(
    variables: Array<{ name: string; value: string }>,
  ): Promise<Array<{ name: string; value: string }>> {
    const next = new Map<string, string>();
    for (const entry of variables) {
      const name = String(entry?.name ?? "").trim();
      if (!name) continue;
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new Error(`Invalid environment variable name: ${name}`);
      }
      next.set(name, String(entry?.value ?? ""));
    }
    await this.database.prepare(`DELETE FROM ${ENV_TABLE}`).run();
    const now = wallNow();
    for (const [name, value] of next) {
      await this.database
        .prepare(
          `INSERT INTO ${ENV_TABLE} (name, value, updated_at) VALUES (?, ?, ?)`,
        )
        .bind(name, value, now)
        .run();
    }
    this.envVars = next;
    this.applyEnvVars();
    return [...next.entries()]
      .map(([name, value]) => ({ name, value }))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  /** 从数据库恢复环境变量并注入 process.env。 */
  private async loadEnvVars(): Promise<void> {
    try {
      const rows = await this.database
        .prepare(`SELECT name, value FROM ${ENV_TABLE}`)
        .all<{ name: string; value: string }>();
      if (rows.length === 0 && this.initialEnvVars.length > 0) {
        await this.setEnvVars(this.initialEnvVars);
        return;
      }
      this.envVars = new Map(rows.map((row) => [row.name, row.value]));
      this.applyEnvVars();
    } catch (error) {
      console.error("[convex] failed to load environment variables:", error);
      this.envVars = new Map();
    }
  }

  /** 关闭引擎时恢复 process.env，避免测试 / 热重载留下注入值。 */
  private restoreEnvVars(): void {
    const proc = (
      globalThis as {
        process?: { env?: Record<string, string | undefined> };
      }
    ).process;
    const env = proc?.env;
    if (!env) return;
    for (const [name, original] of this.envOriginals) {
      if (original === undefined) delete env[name];
      else env[name] = original;
    }
    this.envOriginals.clear();
  }
  /**
   * 把当前变量写入 `process.env`，并恢复被删除变量的原值。
   *
   * 模块顶层读取仍发生在 Engine 创建之前；这个注入主要覆盖函数 handler 内的
   * `process.env.X`，与部署平台在启动时注入变量的行为保持接近。
   */
  private applyEnvVars(): void {
    const proc = (
      globalThis as {
        process?: { env?: Record<string, string | undefined> };
      }
    ).process;
    const env = proc?.env;
    if (!env) return;
    for (const [name, original] of [...this.envOriginals]) {
      if (this.envVars.has(name)) continue;
      if (original === undefined) delete env[name];
      else env[name] = original;
      this.envOriginals.delete(name);
    }
    for (const [name, value] of this.envVars) {
      if (!this.envOriginals.has(name)) {
        this.envOriginals.set(name, env[name]);
      }
      env[name] = value;
    }
  }
  /** 从数据库恢复最近的执行指标（DO 驱逐 / 进程重启后仍然可用）。 */
  private async loadMetrics(): Promise<void> {
    try {
      const rows = await this.database
        .prepare(
          `SELECT path, kind, at, duration_ms, status
           FROM ${METRICS_TABLE}
           ORDER BY at DESC
           LIMIT ${METRICS_LIMIT}`,
        )
        .all<{
          path: string;
          kind: ExecutionMetric["kind"];
          at: number;
          duration_ms: number;
          status: ExecutionMetric["status"];
        }>();
      this.metrics = rows.reverse().map((row) => ({
        path: row.path,
        kind: row.kind,
        at: Number(row.at),
        durationMs: Number(row.duration_ms),
        status: row.status,
      }));
    } catch (error) {
      // 指标不是关键路径；读取失败时从空列表开始。
      console.error("[convex] failed to load metrics:", error);
      this.metrics = [];
    }
  }

  /** 单调时钟；Cloudflare Workers 的 wallNow() 在一次请求内可能不前进。 */
  private monotonicNow(): number {
    return typeof performance !== "undefined" &&
      typeof performance.now === "function"
      ? performance.now()
      : wallNow();
  }

  /** 生成一次执行 / 请求的短 ID；Workers、Bun、Node 都提供 crypto.randomUUID。 */
  private newId(prefix: string): string {
    const uuid = (
      globalThis as { crypto?: { randomUUID?: () => string } }
    ).crypto?.randomUUID?.();
    return (
      prefix +
      (uuid ?? Math.random().toString(36).slice(2) + wallNow().toString(36))
    );
  }

  /**
   * 为一次函数执行创建上下文。
   *
   * 顶层调用生成 requestId；嵌套 action 调用继承父 requestId，并把自己的
   * executionId 设为子执行的 parentExecutionId。
   */
  private createExecutionMeta(options: RunOptions): ExecutionMeta {
    const parent = options.meta;
    const executionId = this.newId("exec_");
    const requestId =
      parent?.requestId ?? options.requestId ?? this.newId("req_");
    return {
      requestId,
      executionId,
      ...(parent?.executionId ? { parentExecutionId: parent.executionId } : {}),
      rootExecutionId: parent?.rootExecutionId ?? executionId,
      caller: parent ? "nested" : (options.caller ?? "client"),
      identityType:
        parent?.identityType ??
        (options.identity != null
          ? "user"
          : options.allowInternal
            ? "system"
            : "anonymous"),
      depth: parent ? parent.depth + 1 : 0,
    };
  }

  /** 空资源计数；平台 adapter 可以再补 memory / DB / file 计数。 */
  private createResources(
    cpuTimeMs: number,
    returnBytes: number,
  ): ExecutionResources {
    return {
      memoryMb: 0,
      cpuTimeMs,
      dbRowsRead: 0,
      dbRowsWritten: 0,
      dbBytesRead: 0,
      dbBytesWritten: 0,
      fileBytesRead: 0,
      fileBytesWritten: 0,
      textSearchBytesQueried: 0,
      textSearchBytesWritten: 0,
      vectorSearchBytesQueried: 0,
      vectorSearchBytesWritten: 0,
      returnBytes,
    };
  }

  /**
   * 统计返回值 JSON 字节数。
   *
   * 只在启用平台遥测时计算，避免给没有 telemetry 的部署增加 JSON 序列化成本；
   * 大返回值 / 循环引用失败时返回 0。
   */
  private measureReturnBytes(value: unknown): number {
    if (!this.platform) return 0;
    try {
      const serialized = JSON.stringify(value);
      if (typeof serialized !== "string") return 0;
      return new TextEncoder().encode(serialized).byteLength;
    } catch {
      return 0;
    }
  }

  /** 记录一次执行指标；系统函数自身不进入指标，避免刷屏。 */
  private async recordMetric(
    path: string,
    kind: ExecutionMetric["kind"],
    at: number,
    status: ExecutionMetric["status"],
    meta: ExecutionMeta,
    extra: {
      error?: string;
      returnBytes?: number;
      statusCode?: number;
      /** 单调时钟耗时；wallNow() 在 Workers 请求内可能不前进。 */
      durationMs?: number;
    } = {},
  ): Promise<void> {
    if (path.startsWith("_system/")) return;
    const durationMs = Math.max(0, extra.durationMs ?? wallNow() - at);
    const finishedAt = at + durationMs;
    const metric: ExecutionMetric = {
      path,
      kind,
      at,
      finishedAt,
      durationMs,
      status,
      meta,
      resources: this.createResources(durationMs, extra.returnBytes ?? 0),
      ...(extra.error ? { error: extra.error.slice(0, 2048) } : {}),
      ...(extra.statusCode !== undefined
        ? { statusCode: extra.statusCode }
        : {}),
    };
    this.metrics.push(metric);
    if (this.metrics.length > METRICS_LIMIT) {
      this.metrics.splice(0, this.metrics.length - METRICS_LIMIT);
    }
    // 平台遥测是旁路：失败只警告，不能影响函数结果。
    try {
      this.platform?.telemetry.recordCall(metric);
    } catch (error) {
      console.warn("[convex] platform telemetry failed:", error);
    }
    try {
      await this.database
        .prepare(
          `INSERT INTO ${METRICS_TABLE} (path, kind, at, duration_ms, status)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .bind(
          metric.path,
          metric.kind,
          metric.at,
          metric.durationMs,
          metric.status,
        )
        .run();
      // 每 200 条裁剪一次，避免每条都执行 DELETE 子查询。
      if (this.metrics.length % 200 === 0) {
        await this.database
          .prepare(
            `DELETE FROM ${METRICS_TABLE}
             WHERE id NOT IN (
               SELECT id FROM ${METRICS_TABLE}
               ORDER BY at DESC LIMIT ${METRICS_LIMIT}
             )`,
          )
          .run();
      }
    } catch (error) {
      // 指标写失败不能影响函数结果。
      console.error("[convex] failed to persist metric:", error);
    }
  }

  /** 当前提交版本（提交时间戳，单调递增）。 */
  get version(): number {
    return this.versionValue;
  }

  /** 已挂载的组件（不含根应用）；供 dashboard 的模块 / 组件列表使用。 */
  listComponentTargets(): Array<{
    path: string;
    registry: Map<string, RegisteredFunction>;
  }> {
    return [...this.targets.values()]
      .filter((target) => target.path !== "")
      .map((target) => ({ path: target.path, registry: target.registry }));
  }

  /** 取一个已注册函数（可选组件路径）；`/api/function` 需要按实际种类分发。 */
  getFunction(
    path: string,
    componentPath?: string,
  ): RegisteredFunction | undefined {
    try {
      return this.target(componentPath).registry.get(path);
    } catch {
      return undefined;
    }
  }

  /** 列出所有已注册函数（供 `/api/functions` 与调试用）。 */
  listFunctions(): Array<{
    path: string;
    kind: FunctionKind;
    internal: boolean;
  }> {
    return [...this.registry.values()].map((entry) => ({
      path: entry.path,
      kind: entry.definition.kind,
      internal: entry.definition.internal,
    }));
  }

  /**
   * 注册提交监听器，返回取消函数。
   *
   * 每次写入事务成功提交、版本推进后同步通知；校验失败 / handler 抛错导致
   * 回滚时不会通知。SyncEngine 依赖它把非 WebSocket 来源（HTTP、直接
   * Engine 调用、定时任务）的提交也实时推送给已订阅的连接。
   */
  onCommit(listener: (version: number) => void): () => void {
    this.commitListeners.add(listener);
    return () => this.commitListeners.delete(listener);
  }

  /** 列出 dashboard 的集成。 */
  listIntegrations(): IntegrationConfig[] {
    return [...this.integrations.values()].sort((left, right) =>
      left.kind.localeCompare(right.kind),
    );
  }

  /** 保存（新增或覆盖）一个集成。 */
  saveIntegration(input: {
    kind?: unknown;
    name?: unknown;
    config?: unknown;
  }): IntegrationConfig {
    const kind = typeof input.kind === "string" ? input.kind : "";
    if (!kind) throw new Error("Integration requires a kind");
    const integration: IntegrationConfig = {
      kind,
      name: typeof input.name === "string" ? input.name : kind,
      ...(input.config &&
      typeof input.config === "object" &&
      !Array.isArray(input.config)
        ? { config: input.config as Record<string, string> }
        : {}),
      configuredAt: wallNow(),
    };
    this.integrations.set(kind, integration);
    return integration;
  }

  /** 删除一个集成；返回是否真的存在。 */
  deleteIntegration(kind: string): boolean {
    return this.integrations.delete(kind);
  }

  /** 列出 dashboard 的用量限制。 */
  listUsageLimits(): UsageLimit[] {
    return [...this.usageLimits.values()];
  }

  /** 新增用量限制；缺字段时给安全默认值。 */
  createUsageLimit(input: Partial<UsageLimit>): UsageLimit {
    const limit: UsageLimit = {
      id: `ul_${randomToken()}`,
      metric: typeof input.metric === "string" ? input.metric : "functionCalls",
      window: input.window === "day" ? "day" : "month",
      limitType: input.limitType === "disable" ? "disable" : "warning",
      limit: Number.isFinite(Number(input.limit)) ? Number(input.limit) : 0,
      enabled: input.enabled !== false,
    };
    this.usageLimits.set(limit.id, limit);
    return limit;
  }

  /** 更新用量限制；不存在时返回 null。 */
  updateUsageLimit(id: string, input: Partial<UsageLimit>): UsageLimit | null {
    const existing = this.usageLimits.get(id);
    if (!existing) return null;
    const next: UsageLimit = {
      ...existing,
      ...(typeof input.metric === "string" ? { metric: input.metric } : {}),
      ...(input.window === "day" || input.window === "month"
        ? { window: input.window }
        : {}),
      ...(input.limitType === "disable" || input.limitType === "warning"
        ? { limitType: input.limitType }
        : {}),
      ...(Number.isFinite(Number(input.limit))
        ? { limit: Number(input.limit) }
        : {}),
      ...(typeof input.enabled === "boolean" ? { enabled: input.enabled } : {}),
    };
    this.usageLimits.set(id, next);
    return next;
  }

  /** 删除用量限制；返回是否真的存在。 */
  deleteUsageLimit(id: string): boolean {
    return this.usageLimits.delete(id);
  }

  /** 执行只读查询（已注册路径会从 `ConvexRegistry` 推断参数 / 返回值）。 */
  async runQuery<P extends RegistryPath>(
    path: P,
    args?: RegistryArgs<P>,
    options?: RunOptions,
  ): Promise<RegistryReturns<P>>;
  async runQuery(
    path: string,
    args?: Record<string, unknown>,
    options?: RunOptions,
  ): Promise<unknown>;
  async runQuery(
    path: string,
    args: Record<string, unknown> = {},
    options: RunOptions = {},
  ): Promise<any> {
    const entry = this.require(path, "query", options);
    validateArgs(entry.definition.args as never, args);
    const meta = this.createExecutionMeta(options);
    const started = wallNow();
    const startedPerf = this.monotonicNow();
    try {
      const value = await this.readFunction(entry, args, options);
      await this.recordMetric(path, "query", started, "success", meta, {
        durationMs: this.monotonicNow() - startedPerf,
        returnBytes: this.measureReturnBytes(value),
      });
      return value;
    } catch (error) {
      await this.recordMetric(path, "query", started, "error", meta, {
        durationMs: this.monotonicNow() - startedPerf,
        error: messageOf(error),
      });
      throw error;
    }
  }

  /** 在当前组件的读视图中执行已授权的 query；嵌套调用可读取父事务未提交的内容。 */
  private async readFunction(
    entry: RegisteredFunction,
    args: Record<string, unknown>,
    options: RunOptions,
    pending?: PendingState,
  ): Promise<unknown> {
    const target = this.target(options.componentPath);
    const context = createQueryContext({
      db: this.withScheduledFunctions(
        new DatabaseReader(this.store, target.schema, pending, target.prefix),
        target.path,
      ),
      identity: options.identity,
      storage: this.storage,
      runQuery: async (reference, nestedArgs = {}) => {
        const nested = this.nestedReference(reference, options);
        const query = this.require(nested.path, "query", nested.options);
        validateArgs(query.definition.args as never, nestedArgs);
        return await this.readFunction(
          query,
          nestedArgs,
          nested.options,
          pending,
        );
      },
    });
    const value = await this.invoke(options, () =>
      entry.definition.handler(this.functionContext(context, entry.path), args),
    );
    validateReturns(entry.definition.returns as never, value);
    return value;
  }

  /** 组件生成的引用相对于调用方；持久化句柄解出的路径已经是绝对路径。 */
  private nestedReference(
    reference: FunctionReferenceLike,
    options: RunOptions,
  ) {
    const resolved = resolveFunctionReference(reference);
    const explicit =
      typeof reference === "string"
        ? reference.startsWith("function://")
        : typeof reference.__convexFunctionPath === "string";
    const componentPath = explicit
      ? (resolved.componentPath ?? options.componentPath)
      : [options.componentPath, resolved.componentPath]
          .filter(Boolean)
          .join(".") || undefined;
    return {
      path: resolved.path,
      options: {
        ...options,
        componentPath,
        allowInternal: true,
        allowComponentAccess: true,
      },
    };
  }

  /** 只为已注册的函数发放句柄，并把 SDK 解析限制在当前异步调用内。 */
  private invoke<T>(options: RunOptions, run: () => T): T {
    return withFunctionHandles(
      (reference) => {
        const target = this.nestedReference(reference, options);
        if (
          !this.target(target.options.componentPath).registry.has(target.path)
        ) {
          throw new Error(`Function "${target.path}" is not registered`);
        }
        return stringifyFunctionHandle(
          target.path,
          target.options.componentPath ?? "",
        );
      },
      run,
      this.targets.has("workflow.workpool"),
    );
  }

  /** 批量查询（WebSocket 订阅刷新用）；单条失败不影响其它。 */
  async runQueryBatch(
    queries: BatchQuery[],
    options: RunOptions = {},
  ): Promise<
    Array<{
      id: number;
      ok: boolean;
      value?: unknown;
      errorMessage?: string;
    }>
  > {
    const requestId =
      options.meta?.requestId ?? options.requestId ?? this.newId("req_");
    return Promise.all(
      queries.map(async (query) => {
        try {
          const queryOptions: RunOptions = {
            ...options,
            requestId,
            ...(query.componentPath
              ? { componentPath: query.componentPath }
              : {}),
          };
          const value = await this.runQuery(
            query.path,
            decodeArgsArray(query.args),
            queryOptions,
          );
          return { id: query.id, ok: true, value: value ?? null };
        } catch (error) {
          return {
            id: query.id,
            ok: false,
            errorMessage:
              error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );
  }

  /** 执行 mutation（已注册路径会推断参数 / 返回值）。 */
  async runMutation<P extends RegistryPath>(
    path: P,
    args?: RegistryArgs<P>,
    options?: RunOptions,
  ): Promise<{ value: RegistryReturns<P>; version: number }>;
  async runMutation(
    path: string,
    args?: Record<string, unknown>,
    options?: RunOptions,
  ): Promise<MutationResult>;
  async runMutation(
    path: string,
    args: Record<string, unknown> = {},
    options: RunOptions = {},
  ): Promise<any> {
    const entry = this.require(path, "mutation", options);
    validateArgs(entry.definition.args as never, args);
    const meta = this.createExecutionMeta(options);
    const started = wallNow();
    const startedPerf = this.monotonicNow();
    return this.executeTransaction(async (context) => {
      const value = await entry.definition.handler(
        this.functionContext(context, entry.path),
        args,
      );
      // 在提交前校验返回值：类型不符时不落库，与官方一致。
      validateReturns(entry.definition.returns as never, value);
      return value;
    }, options)
      .then(async (result) => {
        await this.recordMetric(path, "mutation", started, "success", meta, {
          durationMs: this.monotonicNow() - startedPerf,
          returnBytes: this.measureReturnBytes(result.value),
        });
        return { value: result.value ?? null, version: result.version };
      })
      .catch(async (error) => {
        await this.recordMetric(path, "mutation", started, "error", meta, {
          durationMs: this.monotonicNow() - startedPerf,
          error: messageOf(error),
        });
        throw error;
      });
  }

  /**
   * 在真实写事务里运行任意 handler。
   *
   * 测试 / 高级用法：与 mutation 共享串行化、事务提交与版本广播；
   * handler 抛错时整笔回滚。返回提交后的版本号。
   */
  async run<T>(
    handler: (context: MutationContext) => T | Promise<T>,
    options: RunOptions = {},
  ): Promise<{ value: T; version: number }> {
    return this.executeTransaction(handler, options);
  }

  /** mutation / run 共用的写事务执行器。 */
  private async executeTransaction<T>(
    handler: (context: MutationContext) => T | Promise<T>,
    options: RunOptions,
  ): Promise<{ value: T; version: number }> {
    return this.enqueueWrite(async () => {
      const pending = createPendingState();
      const scheduledJobs: PendingScheduledJob[] = [];
      const value = await this.writeFunction(
        handler,
        options,
        pending,
        scheduledJobs,
      );
      const version = Math.max(wallNow(), this.versionValue + 1);
      // 定时任务和文档 / 版本写在同一笔事务里：任一侧失败都整体回滚。
      await this.store.commit(
        pending.operations,
        version,
        this.scheduledJobStatements(scheduledJobs),
      );
      this.versionValue = version;
      if (scheduledJobs.length > 0) {
        try {
          await this.refreshJobTimer();
        } catch (error) {
          // 任务已持久化，定时器失败只影响本进程；下次启动会重新挂载。
          console.error("[convex] failed to refresh job timer:", error);
        }
      }
      for (const listener of this.commitListeners) {
        try {
          listener(version);
        } catch (error) {
          console.error("[convex] commit listener failed:", error);
        }
      }
      return { value, version };
    });
  }

  /** 提供官方组件用于定位当前 UDF 的元数据，不把请求内部信息暴露给组件。 */
  private functionContext<T extends object>(ctx: T, name: string): T {
    return Object.assign(ctx, {
      meta: {
        getFunctionMetadata: async () => ({ name }),
        getSnapshotTs: () => BigInt(this.versionValue) * 1_000_000n,
      },
    });
  }

  /** 将当前组件的持久化 scheduler 数据映射为 SDK 的只读系统表。 */
  private withScheduledFunctions<T extends DatabaseReader>(
    db: T,
    componentPath: string,
    pending: PendingScheduledJob[] = [],
  ): T {
    const assertTable = (table: string) => {
      if (table !== scheduledTable)
        throw new Error(`Unsupported system table ${table}`);
    };
    const load = async (id?: string): Promise<ConvexDocument[]> => {
      const sql = `SELECT * FROM ${JOBS_TABLE} WHERE component_path = ?${id ? " AND id = ?" : ""}`;
      const rows = await this.database
        .prepare(sql)
        .bind(componentPath, ...(id ? [id] : []))
        .all<ScheduledJobRow>();
      const result = new Map<string, ConvexDocument>();
      const format = (job: {
        id: string;
        path: string;
        args: string;
        run_at: number;
        created_at: number;
        status: string;
        error?: string | null;
      }) => ({
        _id: job.id,
        _creationTime: job.created_at,
        name: job.path,
        scheduledTime: job.run_at,
        args: [decodeScheduledArgs(job.args)],
        state:
          job.status === "error"
            ? { kind: "failed", error: job.error ?? "Unknown error" }
            : {
                kind:
                  job.status === "running"
                    ? "inProgress"
                    : job.status === "cancelled"
                      ? "canceled"
                      : job.status,
              },
      });
      for (const row of rows) result.set(row.id, format(row));
      for (const entry of pending) {
        if (id && entry.id !== id) continue;
        if (
          entry.type === "schedule" &&
          entry.componentPath === componentPath
        ) {
          result.set(
            entry.id,
            format({
              ...entry,
              run_at: entry.runAt,
              created_at: wallNow(),
              status: "pending",
            }),
          );
        } else if (entry.type === "cancel") {
          const previous = result.get(entry.id);
          if (previous)
            result.set(entry.id, { ...previous, state: { kind: "canceled" } });
        }
      }
      return [...result.values()];
    };
    db.system = {
      async get(table, id) {
        assertTable(table);
        return (await load(id))[0] ?? null;
      },
      query(table) {
        assertTable(table);
        return new DocumentQuery(table, schedulerSchema, () => load());
      },
    };
    return db;
  }

  /** 给子 mutation 单独的暂存视图；失败时丢弃该步骤的文档及调度操作。 */
  private async writeFunction<T>(
    handler: (context: MutationContext) => T | Promise<T>,
    options: RunOptions,
    pending: PendingState,
    scheduledJobs: PendingScheduledJob[],
  ): Promise<T> {
    const target = this.target(options.componentPath);
    let children: Promise<unknown> = Promise.resolve();
    const context = createMutationContext({
      db: this.withScheduledFunctions(
        new DatabaseWriter(this.store, target.schema, pending, target.prefix),
        target.path,
        scheduledJobs,
      ),
      identity: options.identity,
      storage: this.storage,
      scheduler: this.createScheduler(options.componentPath, scheduledJobs),
      runQuery: async (reference, args = {}) => {
        const nested = this.nestedReference(reference, options);
        const query = this.require(nested.path, "query", nested.options);
        validateArgs(query.definition.args as never, args);
        return await this.readFunction(query, args, nested.options, pending);
      },
      runMutation: (reference, args = {}) => {
        const next = children.then(async () => {
          const nested = this.nestedReference(reference, options);
          const mutation = this.require(
            nested.path,
            "mutation",
            nested.options,
          );
          validateArgs(mutation.definition.args as never, args);
          const child: PendingState = {
            entries: new Map(pending.entries),
            operations: [],
          };
          const jobs: PendingScheduledJob[] = [];
          const value = await this.writeFunction(
            async (ctx) => {
              const result = await mutation.definition.handler(
                this.functionContext(ctx, mutation.path),
                args,
              );
              validateReturns(mutation.definition.returns as never, result);
              return result;
            },
            nested.options,
            child,
            jobs,
          );
          for (const write of child.operations)
            pending.entries.set(write.id, child.entries.get(write.id)!);
          pending.operations.push(...child.operations);
          scheduledJobs.push(...jobs);
          return value ?? null;
        });
        // 同一父函数的并行调用按提交顺序合并，内层调用使用自己的队列，避免互锁。
        children = next.catch(() => undefined);
        return next;
      },
    });
    if (target.path === "auth" && this.convexAuth) {
      Object.assign(context.auth, { signJwt: this.convexAuth.sign });
    }
    try {
      return await this.invoke(options, () => handler(context));
    } finally {
      await children;
    }
  }

  /** 执行 action（已注册路径会推断参数 / 返回值）。 */
  async runAction<P extends RegistryPath>(
    path: P,
    args?: RegistryArgs<P>,
    options?: RunOptions,
  ): Promise<RegistryReturns<P>>;
  async runAction(
    path: string,
    args?: Record<string, unknown>,
    options?: RunOptions,
  ): Promise<unknown>;
  async runAction(
    path: string,
    args: Record<string, unknown> = {},
    options: RunOptions = {},
  ): Promise<any> {
    const entry = this.require(path, "action", options);
    validateArgs(entry.definition.args as never, args);
    const meta = this.createExecutionMeta(options);
    const started = wallNow();
    const startedPerf = this.monotonicNow();
    const context = this.createActionContext({ ...options, meta });
    try {
      const value = await this.invoke(options, () =>
        entry.definition.handler(
          this.functionContext(context, entry.path),
          args,
        ),
      );
      validateReturns(entry.definition.returns as never, value);
      await this.recordMetric(path, "action", started, "success", meta, {
        durationMs: this.monotonicNow() - startedPerf,
        returnBytes: this.measureReturnBytes(value),
      });
      return value;
    } catch (error) {
      await this.recordMetric(path, "action", started, "error", meta, {
        durationMs: this.monotonicNow() - startedPerf,
        error: messageOf(error),
      });
      throw error;
    }
  }

  /**
   * 关闭引擎（清理定时器；持久化任务保留在数据库里，下次启动会恢复）。
   *
   * 同时清空提交监听器，避免重建 Engine / SyncEngine 时旧订阅残留。
   */
  close(): void {
    this.closed = true;
    this.clearJobTimer();
    this.commitListeners.clear();
    this.restoreEnvVars();
  }

  // --------------------------------------------------------------------------
  // HTTP actions（convex/http.ts）
  // --------------------------------------------------------------------------

  /**
   * 在已加载的 httpRouter 里查找路由。
   *
   * 同时支持直接路径与 `/_http<path>`：flat 和前端共用同一个 Nitro server，
   * 根路径通常被页面/SPA 占用，因此 `/_http` 前缀是稳定入口；直接路径留给
   * 纯后端部署或自己挂载 `createHttpHandler` 的场景。
   */
  lookupHttpAction(pathname: string, method: string): HttpActionMatch | null {
    if (this.httpRouters.length === 0) return null;
    const candidates: Array<{ lookupPath: string; requestPath: string }> = [
      { lookupPath: pathname, requestPath: pathname },
    ];
    if (pathname === "/_http") {
      candidates.push({ lookupPath: "/", requestPath: "/" });
    } else if (pathname.startsWith("/_http/")) {
      const stripped = pathname.slice("/_http".length);
      candidates.push({ lookupPath: stripped, requestPath: stripped });
    }

    for (const candidate of candidates) {
      for (const router of this.httpRouters) {
        const lookup = (router as { lookup?: unknown } | null)?.lookup;
        if (typeof lookup !== "function") continue;
        try {
          const match = (
            lookup as (
              path: string,
              method: string,
            ) => [unknown, string, string] | null
          ).call(router, candidate.lookupPath, method);
          if (!match) continue;
          return {
            handler: match[0],
            method: match[1] ?? method,
            routePath: match[2] ?? candidate.lookupPath,
            requestPath: candidate.requestPath,
          };
        } catch {
          // 单个 router 解析失败不影响其它 router。
        }
      }
    }
    return null;
  }

  /** 执行命中的 HTTP action，并把返回值规整成标准 `Response`。 */
  async runHttpAction(
    match: HttpActionMatch,
    request: Request,
  ): Promise<Response> {
    // 官方 httpAction 的外层函数只负责连接 Convex syscall，Core 直接调用原 handler。
    const handler =
      typeof match.handler === "function"
        ? ((match.handler as { _handler?: unknown })._handler ?? match.handler)
        : (match.handler as { handler?: unknown } | null)?.handler;
    if (typeof handler !== "function") {
      throw new Error(`HTTP route ${match.routePath} has no handler`);
    }

    const url = new URL(request.url);
    // `/_http/foo` 对 handler 来说应该看到 `/foo`，与 Convex 的 site URL 一致。
    //
    // 重写路径时要保留原请求的方法、头和 body：不能把 `Request` 直接当
    // `RequestInit` 传给构造函数（类型上不合法，运行时也会丢掉部分字段）。
    const rewrittenInit = {
      method: request.method,
      headers: request.headers,
      ...(request.body ? { body: request.body, duplex: "half" } : {}),
    } as RequestInit;
    const rewrittenUrl = new URL(match.requestPath + url.search, url.origin)
      .href;
    const target =
      match.requestPath === url.pathname
        ? request
        : new Request(rewrittenUrl, rewrittenInit);

    const meta = this.createExecutionMeta({
      caller: "http",
      allowInternal: true,
    });
    const started = wallNow();
    const startedPerf = this.monotonicNow();
    try {
      const response = await (
        handler as (
          context: HttpActionContext,
          request: Request,
        ) => Response | Promise<Response>
      )(this.createActionContext({ meta, allowInternal: true }), target);
      if (!(response instanceof Response)) {
        throw new Error(`HTTP route ${match.routePath} must return a Response`);
      }
      await this.recordMetric(
        `http:${match.routePath}`,
        "action",
        started,
        "success",
        meta,
        {
          durationMs: this.monotonicNow() - startedPerf,
          statusCode: response.status,
        },
      );
      // HEAD 复用 GET 的 handler，但按 HTTP 语义丢弃 body。
      if (request.method === "HEAD") {
        return new Response(null, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      }
      return response;
    } catch (error) {
      await this.recordMetric(
        `http:${match.routePath}`,
        "action",
        started,
        "error",
        meta,
        {
          durationMs: this.monotonicNow() - startedPerf,
          statusCode: 500,
          error: messageOf(error),
        },
      );
      throw error;
    }
  }

  // --------------------------------------------------------------------------
  // 内部实现
  // --------------------------------------------------------------------------

  /** 组装 action 上下文（普通 action 与 HTTP action 共用）。 */
  private createActionContext(options: RunOptions): ActionContext {
    // 组件里调用本组件的函数时引用是普通字符串，默认沿用当前组件；
    // 带 `__componentPath` 的对象引用则可以指向任意已挂载组件（绝对路径）。
    return createActionContext({
      identity: options.identity,
      storage: this.storage,
      scheduler: this.createScheduler(options.componentPath),
      runQuery: (reference, args) => {
        const resolved = this.nestedReference(reference, options);
        return this.runQuery(resolved.path, args ?? {}, resolved.options);
      },
      runMutation: async (reference, args) => {
        const resolved = this.nestedReference(reference, options);
        // 官方 `ctx.runMutation` 返回函数值，而不是 `{ value, version }`。
        const result = await this.runMutation(
          resolved.path,
          args ?? {},
          resolved.options,
        );
        return result.value;
      },
      runAction: (reference, args) => {
        const resolved = this.nestedReference(reference, options);
        return this.runAction(resolved.path, args ?? {}, resolved.options);
      },
    });
  }

  /** 取某个命名空间；组件未挂载时给出明确错误。 */
  private target(componentPath: string | undefined): EngineTarget {
    const key = componentPath ?? "";
    const target = this.targets.get(key);
    if (!target) {
      throw new Error(
        key ? `Component "${key}" is not mounted` : "Engine is not initialized",
      );
    }
    return target;
  }

  private require(
    path: string,
    kind: FunctionKind,
    options: RunOptions,
  ): RegisteredFunction {
    if (options.componentPath && options.allowComponentAccess === false) {
      throw new Error(
        "Only administrators can call component functions directly",
      );
    }
    const target = this.target(options.componentPath);
    const entry = target.registry.get(path);
    if (!entry) {
      throw new Error(
        `Function "${path}" is not registered` +
          (options.componentPath
            ? ` in component "${options.componentPath}"`
            : ""),
      );
    }
    if (entry.definition.kind !== kind) {
      throw new Error(
        `Function "${path}" is a ${entry.definition.kind}, not a ${kind}`,
      );
    }
    if (entry.definition.internal && !options.allowInternal) {
      throw new Error(
        `Function "${path}" is internal and cannot be called by clients`,
      );
    }
    return entry;
  }

  private buildRegistry(): void {
    for (const [path, entry] of this.buildModuleRegistry(this.modules)) {
      this.registry.set(path, entry);
    }
    this.targets.set("", {
      path: "",
      prefix: "",
      schema: this.schema,
      registry: this.registry,
    });
  }

  /** 从一个 `{ module: namespace }` 表里收集函数定义。 */
  private buildModuleRegistry(
    modules: Record<string, Record<string, unknown>>,
  ): Map<string, RegisteredFunction> {
    const registry = new Map<string, RegisteredFunction>();
    for (const [moduleName, namespace] of Object.entries(modules)) {
      if (!namespace || typeof namespace !== "object") continue;
      for (const [exportName, value] of Object.entries(namespace)) {
        if (!isFunctionDefinition(value)) continue;
        const path = `${moduleName}:${exportName}`;
        registry.set(path, {
          path,
          module: moduleName,
          name: exportName,
          definition: value,
        });
      }
    }
    return registry;
  }

  /** 递归注册组件（`parent.child` 路径 + `parent/child` 表前缀）。 */
  private buildComponents(
    inputs: Record<string, ComponentDefinitionInput>,
    parentPath = "",
    parentPrefix = "",
  ): void {
    for (const [name, input] of Object.entries(inputs)) {
      if (!input || typeof input !== "object") continue;
      if (name.includes(".") || name.includes("/")) {
        throw new Error(
          `Component mount name "${name}" must not contain "." or "/"`,
        );
      }
      const path = parentPath ? `${parentPath}.${name}` : name;
      const prefix = parentPrefix ? `${parentPrefix}/${name}` : name;
      const registry = this.buildModuleRegistry(input.modules ?? {});
      const schema = normalizeSchema(input.schema);
      this.store.registerSchema(schema, prefix);
      this.targets.set(path, { path, prefix, schema, registry });
      this.buildComponents(input.components ?? {}, path, prefix);
    }
  }

  /** 串行化写入，避免同一实例内并发事务。 */
  private enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(task, task);
    // 队列本身不能因为某次失败而中断，失败信息由调用方拿到。
    this.writeQueue = run.catch(() => undefined);
    return run;
  }

  /**
   * `ctx.scheduler`：把定时任务写进 `_convex_jobs`，由引擎的定时器触发。
   *
   * 与旧的内存实现相比，任务在进程重启后仍然存在；多副本之间没有抢占锁
   * （单实例部署模型），serverless 平台需要用外部 cron 调用
   * `engine.runDueJobs()`，接口保持不变。
   */
  private createScheduler(
    defaultComponentPath?: string,
    pending?: PendingScheduledJob[],
  ): SchedulerApi {
    const schedule = async (
      runAt: number,
      reference: FunctionReferenceLike,
      args: Record<string, unknown> | undefined,
    ): Promise<string> => {
      const resolved = this.nestedReference(reference, {
        componentPath: defaultComponentPath,
      });
      const componentPath = resolved.options.componentPath;
      const target = this.target(componentPath);
      const entry = target.registry.get(resolved.path);
      if (!entry) {
        throw new Error(`Function "${resolved.path}" is not registered`);
      }
      if (
        entry.definition.kind !== "mutation" &&
        entry.definition.kind !== "action"
      ) {
        throw new Error(
          "ctx.scheduler can only schedule mutations and actions",
        );
      }
      const jobId = `job_${randomToken()}`;
      const job = {
        type: "schedule" as const,
        id: jobId,
        path: resolved.path,
        kind: entry.definition.kind,
        args: JSON.stringify(convexToJson(args ?? {})),
        runAt: Math.max(runAt, wallNow()),
        componentPath: componentPath ?? "",
      };
      if (pending) {
        pending.push(job);
      } else {
        await this.insertScheduledJob(job);
        await this.refreshJobTimer();
      }
      return jobId;
    };

    return {
      runAfter: async (delayMs, reference, args) =>
        schedule(wallNow() + Math.max(0, delayMs), reference, args),
      runAt: async (timestamp, reference, args) =>
        schedule(timestamp, reference, args),
      cancel: async (jobId) => {
        if (pending) {
          pending.push({ type: "cancel", id: jobId });
          return;
        }
        await this.cancelScheduledJob(jobId);
        await this.refreshJobTimer();
      },
    };
  }

  /** 把 buffer 里的 scheduler 操作转成文档提交事务中的附加语句。 */
  private scheduledJobStatements(
    jobs: PendingScheduledJob[],
  ): CommitStatement[] {
    const now = wallNow();
    return jobs.map((job) =>
      job.type === "cancel"
        ? {
            sql: `UPDATE ${JOBS_TABLE} SET status = 'cancelled'
                  WHERE id = ? AND status = 'pending'`,
            params: [job.id],
          }
        : {
            sql: `INSERT INTO ${JOBS_TABLE}
                  (id, path, kind, args, run_at, status, created_at, component_path)
                  VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
            params: [
              job.id,
              job.path,
              job.kind,
              job.args,
              job.runAt,
              now,
              job.componentPath,
            ],
          },
    );
  }

  private async insertScheduledJob(job: {
    id: string;
    path: string;
    kind: string;
    args: string;
    runAt: number;
    componentPath: string;
  }): Promise<void> {
    await this.database
      .prepare(
        `INSERT INTO ${JOBS_TABLE}
         (id, path, kind, args, run_at, status, created_at, component_path)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .bind(
        job.id,
        job.path,
        job.kind,
        job.args,
        job.runAt,
        wallNow(),
        job.componentPath,
      )
      .run();
  }

  private async cancelScheduledJob(jobId: string): Promise<void> {
    await this.database
      .prepare(
        `UPDATE ${JOBS_TABLE} SET status = 'cancelled'
         WHERE id = ? AND status = 'pending'`,
      )
      .bind(jobId)
      .run();
  }

  // --------------------------------------------------------------------------
  // 持久化任务 / crons
  // --------------------------------------------------------------------------

  /** 建表（幂等）。 */
  private async initializeJobStore(): Promise<void> {
    await this.database.exec(
      `CREATE TABLE IF NOT EXISTS ${JOBS_TABLE} (
         id TEXT PRIMARY KEY,
         path TEXT NOT NULL,
         kind TEXT NOT NULL,
         args TEXT NOT NULL,
         run_at INTEGER NOT NULL,
         status TEXT NOT NULL,
         created_at INTEGER NOT NULL,
         error TEXT,
         component_path TEXT NOT NULL DEFAULT ''
       )`,
    );
    // 兼容旧库：升级前没有 component_path 列。
    try {
      await this.database.exec(
        `ALTER TABLE ${JOBS_TABLE} ADD COLUMN component_path TEXT NOT NULL DEFAULT ''`,
      );
    } catch {
      // 列已存在。
    }
    await this.database.exec(
      `CREATE INDEX IF NOT EXISTS ${JOBS_TABLE}_due
         ON ${JOBS_TABLE} (status, run_at)`,
    );
    await this.database.exec(
      `CREATE TABLE IF NOT EXISTS ${CRONS_TABLE} (
         name TEXT PRIMARY KEY,
         path TEXT NOT NULL,
         args TEXT NOT NULL,
         schedule TEXT NOT NULL,
         next_run INTEGER NOT NULL,
         last_run INTEGER,
         last_error TEXT
       )`,
    );
    await this.database.exec(
      `CREATE TABLE IF NOT EXISTS ${CRON_RUNS_TABLE} (
         id TEXT PRIMARY KEY,
         name TEXT NOT NULL,
         path TEXT NOT NULL,
         started_at INTEGER NOT NULL,
         finished_at INTEGER NOT NULL,
         error TEXT
       )`,
    );
    await this.database.exec(
      `CREATE INDEX IF NOT EXISTS ${CRON_RUNS_TABLE}_name
         ON ${CRON_RUNS_TABLE} (name, started_at)`,
    );
    await this.database.exec(
      `CREATE TABLE IF NOT EXISTS ${METRICS_TABLE} (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         path TEXT NOT NULL,
         kind TEXT NOT NULL,
         at INTEGER NOT NULL,
         duration_ms INTEGER NOT NULL,
         status TEXT NOT NULL
       )`,
    );
    await this.database.exec(
      `CREATE INDEX IF NOT EXISTS ${METRICS_TABLE}_at
         ON ${METRICS_TABLE} (at)`,
    );
    await this.database.exec(
      `CREATE TABLE IF NOT EXISTS ${ENV_TABLE} (
         name TEXT PRIMARY KEY,
         value TEXT NOT NULL,
         updated_at INTEGER NOT NULL
       )`,
    );
  }

  /**
   * 把根应用 `convex/crons.ts` 的声明同步进数据库。
   *
   * 对齐官方 Convex：只有根目录 `convex/crons.ts` 是静态 cron 来源，挂载
   * 组件不支持组件内的 `crons.ts`。因此这里只在根应用注册表里解析目标；
   * 组件函数需要通过根应用 wrapper + `ctx.scheduler` 调度。
   *
   * 同名任务的函数 / 参数 / 表达式没变时保留原来的 `next_run`（避免每次
   * 重建都重置计时）；删掉的声明会从表里移除，避免旧任务继续跑。
   */
  private async syncCrons(): Promise<void> {
    const specs = readCronSpecs(this.crons);
    const rows = await this.database
      .prepare(`SELECT * FROM ${CRONS_TABLE}`)
      .all<CronRow>();
    const existing = new Map(rows.map((row) => [row.name, row]));

    if (specs.length === 0) {
      if (rows.length > 0) {
        await this.database.prepare(`DELETE FROM ${CRONS_TABLE}`).run();
      }
      return;
    }

    const now = wallNow();
    const seen = new Set<string>();
    for (const spec of specs) {
      const entry = this.registry.get(spec.path);
      if (
        !entry ||
        (entry.definition.kind !== "mutation" &&
          entry.definition.kind !== "action")
      ) {
        console.warn(
          `[convex] cron "${spec.identifier}" targets an unknown or non-schedulable function: ${spec.path}`,
        );
        continue;
      }
      seen.add(spec.identifier);
      const argsJson = JSON.stringify(spec.args ?? {});
      const scheduleJson = JSON.stringify(spec.schedule);
      const previous = existing.get(spec.identifier);
      if (
        previous &&
        previous.path === spec.path &&
        previous.args === argsJson &&
        previous.schedule === scheduleJson
      ) {
        continue;
      }
      const nextRun = computeNextRun(spec.schedule, now);
      await this.database
        .prepare(
          `INSERT INTO ${CRONS_TABLE}
           (name, path, args, schedule, next_run, last_run, last_error)
           VALUES (?, ?, ?, ?, ?, NULL, NULL)
           ON CONFLICT(name) DO UPDATE SET
             path = excluded.path,
             args = excluded.args,
             schedule = excluded.schedule,
             next_run = excluded.next_run,
             last_error = NULL`,
        )
        .bind(spec.identifier, spec.path, argsJson, scheduleJson, nextRun)
        .run();
    }

    for (const name of existing.keys()) {
      if (seen.has(name)) continue;
      await this.database
        .prepare(`DELETE FROM ${CRONS_TABLE} WHERE name = ?`)
        .bind(name)
        .run();
    }
  }

  /** 最近的下一次执行时间（普通任务与 cron 取最小值）。 */
  private async nextDueAt(): Promise<number | null> {
    const job = await this.database
      .prepare(
        `SELECT MIN(run_at) AS at FROM ${JOBS_TABLE} WHERE status = 'pending'`,
      )
      .get<{ at: number | null }>();
    const cron = await this.database
      .prepare(`SELECT MIN(next_run) AS at FROM ${CRONS_TABLE}`)
      .get<{ at: number | null }>();
    const values = [job?.at, cron?.at].filter(
      (value): value is number => typeof value === "number",
    );
    return values.length > 0 ? Math.min(...values) : null;
  }

  /** 按最近的任务调整定时器；没有任务时清掉。 */
  private async refreshJobTimer(): Promise<void> {
    if (this.closed) return;
    let next: number | null;
    try {
      next = await this.nextDueAt();
    } catch {
      // 数据库暂时不可用时不要留一个会无限重试的定时器。
      return;
    }
    if (next === null) {
      this.clearJobTimer();
      return;
    }
    if (
      this.jobTimer !== undefined &&
      this.jobTimerAt !== undefined &&
      this.jobTimerAt <= next
    ) {
      return;
    }
    this.clearJobTimer();
    this.jobTimerAt = next;
    if (this.timerDriver) {
      await this.timerDriver.schedule(next);
      return;
    }
    const delay = Math.min(Math.max(0, next - wallNow()), MAX_TIMER_DELAY);
    const timer = setTimeout(() => {
      this.jobTimer = undefined;
      this.jobTimerAt = undefined;
      void this.runDueJobs();
    }, delay);
    (timer as unknown as { unref?: () => void }).unref?.();
    this.jobTimer = timer;
  }

  private clearJobTimer(): void {
    if (this.timerDriver) {
      this.timerDriver.clear();
      this.jobTimerAt = undefined;
      return;
    }
    if (this.jobTimer === undefined) return;
    clearTimeout(this.jobTimer);
    this.jobTimer = undefined;
    this.jobTimerAt = undefined;
  }

  // --------------------------------------------------------------------------
  // dashboard 调度视图
  // --------------------------------------------------------------------------

  /** 列出待执行的普通调度任务（dashboard 的 Scheduled Functions）。 */
  async listScheduledJobs(): Promise<ScheduledJobInfo[]> {
    const rows = await this.database
      .prepare(
        `SELECT id, path, kind, args, run_at, status, created_at, component_path, error
         FROM ${JOBS_TABLE}
         WHERE status = 'pending'
         ORDER BY run_at ASC`,
      )
      .all<ScheduledJobRow>();
    return rows.map((row) => ({
      id: row.id,
      path: row.path,
      kind: row.kind,
      args: row.args,
      runAt: Number(row.run_at),
      status: row.status,
      createdAt: Number(row.created_at),
      componentPath: row.component_path ?? "",
      error: row.error ?? null,
    }));
  }

  /** 列出 `convex/crons.ts` 同步进数据库的 cron 任务。 */
  async listCronRows(): Promise<CronJobInfo[]> {
    const rows = await this.database
      .prepare(
        `SELECT name, path, args, schedule, next_run, last_run, last_error
         FROM ${CRONS_TABLE}
         ORDER BY name ASC`,
      )
      .all<CronRow & { last_run: number | null; last_error: string | null }>();
    return rows.map((row) => ({
      name: row.name,
      path: row.path,
      args: row.args,
      schedule: row.schedule,
      nextRun: Number(row.next_run),
      lastRun: row.last_run === null ? null : Number(row.last_run),
      lastError: row.last_error ?? null,
    }));
  }

  /** 列出 cron 运行记录（最新在前）；传 name 时只看某个任务。 */
  async listCronRuns(name?: string, limit = 50): Promise<CronRunInfo[]> {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 200));
    const rows = name
      ? await this.database
          .prepare(
            `SELECT id, name, path, started_at, finished_at, error
             FROM ${CRON_RUNS_TABLE}
             WHERE name = ?
             ORDER BY started_at DESC
             LIMIT ?`,
          )
          .bind(name, safeLimit)
          .all<{
            id: string;
            name: string;
            path: string;
            started_at: number;
            finished_at: number;
            error: string | null;
          }>()
      : await this.database
          .prepare(
            `SELECT id, name, path, started_at, finished_at, error
             FROM ${CRON_RUNS_TABLE}
             ORDER BY started_at DESC
             LIMIT ?`,
          )
          .bind(safeLimit)
          .all<{
            id: string;
            name: string;
            path: string;
            started_at: number;
            finished_at: number;
            error: string | null;
          }>();
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      path: row.path,
      startedAt: Number(row.started_at),
      finishedAt: Number(row.finished_at),
      status: row.error ? ("error" as const) : ("success" as const),
      error: row.error ?? null,
    }));
  }

  /** 写入一条 cron 运行记录，并裁剪超过上限的旧记录。 */
  private async recordCronRun(
    name: string,
    path: string,
    startedAt: number,
    finishedAt: number,
    scheduledAt: number,
    error: string | null,
  ): Promise<void> {
    const run: CronRunRecord = {
      id: "run_" + randomToken(),
      name,
      path,
      startedAt,
      finishedAt,
      scheduledAt,
      status: error ? "error" : "success",
      error,
    };
    try {
      this.platform?.telemetry.recordCron(run);
    } catch (cause) {
      console.warn("[convex] platform cron telemetry failed:", cause);
    }
    try {
      await this.database
        .prepare(
          `INSERT INTO ${CRON_RUNS_TABLE}
           (id, name, path, started_at, finished_at, error)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .bind(run.id, name, path, startedAt, finishedAt, error)
        .run();
      await this.database
        .prepare(
          `DELETE FROM ${CRON_RUNS_TABLE}
           WHERE id NOT IN (
             SELECT id FROM ${CRON_RUNS_TABLE}
             ORDER BY started_at DESC LIMIT ${CRON_RUN_LIMIT}
           )`,
        )
        .run();
    } catch (cause) {
      // 运行记录写失败不能影响 cron 本身。
      console.error("[convex] failed to record cron run:", cause);
    }
  }
  /** 取消待执行任务；不传 id 时取消全部。返回实际取消的数量。 */
  async cancelScheduledJobs(ids?: string[]): Promise<number> {
    let cancelled = 0;
    if (ids && ids.length > 0) {
      for (const id of ids) {
        const row = await this.database
          .prepare(
            `SELECT id FROM ${JOBS_TABLE} WHERE id = ? AND status = 'pending'`,
          )
          .bind(id)
          .get<{ id: string }>();
        if (!row) continue;
        await this.database
          .prepare(
            `UPDATE ${JOBS_TABLE} SET status = 'cancelled'
             WHERE id = ? AND status = 'pending'`,
          )
          .bind(id)
          .run();
        cancelled += 1;
      }
    } else {
      const row = await this.database
        .prepare(
          `SELECT COUNT(*) AS count FROM ${JOBS_TABLE} WHERE status = 'pending'`,
        )
        .get<{ count: number }>();
      cancelled = Number(row?.count ?? 0);
      if (cancelled > 0) {
        await this.database
          .prepare(
            `UPDATE ${JOBS_TABLE} SET status = 'cancelled' WHERE status = 'pending'`,
          )
          .run();
      }
    }
    await this.refreshJobTimer();
    return cancelled;
  }
  /**
   * 执行所有到期的普通任务与 cron。
   *
   * 公开给 serverless 平台：没有长驻进程时，可以由 Nitro Task / 平台 cron
   * 定时调用一次；同一次调用内部是串行的。
   */
  async runDueJobs(): Promise<void> {
    if (this.closed || this.jobsRunning) {
      await this.refreshJobTimer();
      return;
    }
    this.jobsRunning = true;
    try {
      const now = wallNow();
      const jobs = await this.database
        .prepare(
          `SELECT id, path, kind, args, run_at, component_path FROM ${JOBS_TABLE}
           WHERE status = 'pending' AND run_at <= ?
           ORDER BY run_at LIMIT 50`,
        )
        .bind(now)
        .all<ScheduledJobRow>();
      for (const job of jobs) {
        await this.database
          .prepare(`UPDATE ${JOBS_TABLE} SET status = 'running' WHERE id = ?`)
          .bind(job.id)
          .run();
        try {
          const args = decodeScheduledArgs(job.args);
          const options: RunOptions = {
            allowInternal: true,
            caller: "scheduler",
            ...(job.component_path
              ? { componentPath: job.component_path }
              : {}),
          };
          if (job.kind === "action") {
            await this.runAction(job.path, args, options);
          } else {
            await this.runMutation(job.path, args, options);
          }
          await this.database
            .prepare(`UPDATE ${JOBS_TABLE} SET status = 'success' WHERE id = ?`)
            .bind(job.id)
            .run();
        } catch (error) {
          await this.database
            .prepare(
              `UPDATE ${JOBS_TABLE} SET status = 'error', error = ? WHERE id = ?`,
            )
            .bind(messageOf(error), job.id)
            .run();
          console.error(`[convex] scheduled job "${job.path}" failed:`, error);
        }
      }

      const crons = await this.database
        .prepare(
          `SELECT name, path, args, schedule, next_run FROM ${CRONS_TABLE}
           WHERE next_run <= ? ORDER BY next_run LIMIT 20`,
        )
        .bind(now)
        .all<CronRow>();
      for (const cron of crons) {
        const startedAt = wallNow();
        const startedPerf = this.monotonicNow();
        let errorMessage: string | null = null;
        try {
          const args = decodeScheduledArgs(cron.args);
          const entry = this.registry.get(cron.path);
          const options: RunOptions = { allowInternal: true, caller: "cron" };
          if (entry?.definition.kind === "action") {
            await this.runAction(cron.path, args, options);
          } else {
            await this.runMutation(cron.path, args, options);
          }
        } catch (error) {
          errorMessage = messageOf(error);
          console.error(`[convex] cron "${cron.name}" failed:`, error);
        }
        let schedule: CronSchedule;
        try {
          schedule = JSON.parse(cron.schedule) as CronSchedule;
        } catch {
          schedule = { type: "interval", seconds: 60 };
        }
        const nextRun = computeNextRun(
          schedule,
          Math.max(now, Number(cron.next_run) + 1),
        );
        await this.database
          .prepare(
            `UPDATE ${CRONS_TABLE}
             SET last_run = ?, last_error = ?, next_run = ?
             WHERE name = ?`,
          )
          .bind(now, errorMessage, nextRun, cron.name)
          .run();
        await this.recordCronRun(
          cron.name,
          cron.path,
          startedAt,
          startedAt + (this.monotonicNow() - startedPerf),
          Number(cron.next_run),
          errorMessage,
        );
      }
    } finally {
      this.jobsRunning = false;
      await this.refreshJobTimer();
    }
  }
}

/** 把持久化的参数（Convex 线格式 JSON）还原成对象。 */
function decodeScheduledArgs(value: string): Record<string, unknown> {
  const parsed = JSON.parse(value) as unknown;
  const decoded = jsonToConvex(
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : {},
  );
  return decoded && typeof decoded === "object" && !Array.isArray(decoded)
    ? (decoded as Record<string, unknown>)
    : {};
}

/** 随机 job id；避免依赖 crypto.randomUUID（部分平台没有）。 */
function randomToken(): string {
  const bytes = randomBytes(9);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 把 WebSocket 协议里的参数数组解码成对象。
 *
 * 客户端传的是 Convex 线格式（`args: [convexToJson(args)]`），
 * 因此这里必须走 `jsonToConvex`，否则文档 ID 之类的特殊值会解不出来。
 */
export function decodeArgsArray(args: unknown[]): Record<string, unknown> {
  const first = Array.isArray(args) ? args[0] : args;
  if (first === undefined || first === null) return {};
  const decoded = jsonToConvex(first);
  if (
    typeof decoded !== "object" ||
    decoded === null ||
    Array.isArray(decoded)
  ) {
    throw new Error("Function arguments must be an object");
  }
  return decoded as Record<string, unknown>;
}
