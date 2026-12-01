import { createJwksVerifier, type TokenVerifier } from "./auth.ts";
import { DashboardService, type DashboardOptions } from "./dashboard.ts";
import { createHttpApi, type HttpApi } from "./http.ts";
import { createRuntimeWorker } from "./worker.ts";
import type {
  DurableObjectNamespaceLike,
  DurableObjectStateLike,
  RuntimeEnv,
} from "./platform.ts";
import type { RuntimeOptions } from "./runtime.ts";
import { Runtime } from "./runtime.ts";
import { HttpVectorizeIndex, type VectorizeIndexLike } from "./vector.ts";
import { createRuntimeGraph, type ComponentDefinitionInput } from "./components.ts";
import { ShardedAsyncDocumentStore } from "./d1-sharded.ts";
import type { HyperdriveClientLike } from "./hyperdrive.ts";
import type { MysqlClientLike } from "./mysql.ts";
import { createDurableObjectSqlExecutor } from "./sql.ts";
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
} from "./sync-protocol.ts";
import { serializeError } from "./values.ts";
import {
  resolveSyncRegions,
  resolveSyncShardCount,
  resolveSyncShardMapFromEnv,
  syncShardName,
  syncShardNames,
  syncShardRegion,
  type SyncRegionHint,
} from "./sync-topology.ts";
import type { R2BucketLike, R2StorageOptions } from "./storage.ts";
import {
  D1CachedDocumentStore,
  D1DeploymentStore,
  type D1DatabaseLike,
  type D1DeploymentSummary,
} from "./d1.ts";
import type { DocumentStore } from "./database.ts";

/**
 * ============================================================================
 * Cloudflare Durable Object 实现
 * ============================================================================
 *
 * 整体结构（与 Concave 的 Cloudflare 部署拓扑一致）：
 *
 *   浏览器 / Convex 客户端
 *          │
 *          ├── /api/query|mutation|action ──► VultroDO（事务 + 存储）
 *          │
 *          └── /api/<version>/sync (WS) ────► VultroSyncDO（订阅 + 广播）
 *                                                    │
 *                                                    └── 内部 query 调用 VultroDO
 *
 * VultroDO：
 *   - 真正的“事务器”，所有写入都经过它串行提交；
 *   - 持有 DocumentStore 与函数运行时；
 *   - 提交后通过 `onCommit` 通知 VultroSyncDO。
 *
 * VultroSyncDO：
 *   - 管理 WebSocket 连接、每个连接的 query 集合与同步版本；
 *   - 收到提交通知后重新执行订阅 query，向客户端推送 Transition；
 *   - 客户端通过 WebSocket 发起的 mutation/action 也由它转发给 VultroDO。
 */

/** 一个 WebSocket 连接对应的内存状态。 */
type AuthErrorServerMessage = Extract<ServerMessage, { type: "AuthError" }>;

interface SyncConnection {
  id: string;
  ws: any;
  connected: boolean;
  closed: boolean;
  sessionId?: string;
  /** 该连接当前已知的同步版本。 */
  version: SyncVersion;
  /** 通过 JWT 验签得到的身份；匿名连接为 undefined。 */
  identity?: unknown;
  /** 是否允许调用 `_system/*`（Admin 连接 + localhost / 正确 token）。 */
  allowSystem: boolean;
  /** 连接是否来自 localhost（用于本地 dashboard 的 Admin 授权）。 */
  local?: boolean;
  /** 该连接订阅的 query：queryId -> 描述。 */
  queries: Map<
    number,
    { queryId: number; path: string; args: unknown[]; componentPath?: string }
  >;
  /** 客户端消息串行队列，防止并发修改同一个连接状态。 */
  messageQueue: Promise<void>;
  /** 发送队列，保证 Transition / Response 的发送顺序。 */
  sendQueue: Promise<void>;
  lastSeen: number;
}

interface VultroDOOptions {
  schema?: unknown;
  modules: Record<string, unknown>;
  /** Dashboard 配置；默认启用、无 token、非只读。 */
  dashboard?: DashboardOptions;
  /**
   * deployment 的公开地址，用于存储 URL / 上传 URL。
   * 未配置时读取 `VULTRO_DEPLOYMENT_URL`，再退化为相对路径。
   */
  deploymentUrl?: string;
  /** 挂载的 Convex components（显式传入 schema + modules）。 */
  components?: Record<string, ComponentDefinitionInput>;
  /** R2 文件内容后端；未配置时读取 `VULTRO_R2` 绑定。 */
  r2?: R2StorageOptions;
  /** D1 deployment 持久化；未配置时读取 `VULTRO_D1` 绑定。 */
  d1?: { database: D1DatabaseLike; key?: string };
  /** sharded docstore 的 D1 数据库列表；也可通过 VULTRO_D1_SHARD_COUNT 推导。 */
  d1Shards?: D1DatabaseLike[];
  /** sharded docstore 的 shard 数量；绑定名为 VULTRO_D1_0..N-1。 */
  d1ShardCount?: number;
  /** Hyperdrive / Postgres 文档存储；client 或按 env 懒创建。 */
  hyperdrive?: {
    client?: HyperdriveClientLike;
    createClient?: (env: RuntimeEnv) => HyperdriveClientLike;
  };
  /** Hyperdrive / MySQL 文档存储。 */
  mysql?: {
    client?: MysqlClientLike;
    createClient?: (env: RuntimeEnv) => MysqlClientLike;
  };
  /**
   * 文档存储后端：`sqlite`（默认）或 `d1`。
   *
   * `d1` 模式把文档直接保存在 D1（内存读缓存 + 异步批量写），不再写穿
   * deployment 快照；scheduler / storage 仍使用 DO SQLite。
   */
  docstore?: "sqlite" | "d1" | "sharded" | "hyperdrive" | "mysql";
  /** SyncDO 分片 / 区域亲和配置。 */
  sync?: {
    shards?: number;
    regions?: SyncRegionHint[];
    /** `single` / `global-auto`；global-auto 需要 Coordinator + shard-map KV。 */
    topology?: "single" | "global-auto";
    shardsPerRegion?: number;
    targetConnectionsPerShard?: number;
    countryMap?: Record<string, string>;
    regionMap?: Record<string, string>;
    defaultRegion?: string;
    useColoAsRegion?: boolean;
  };
  /** 外部 Cloudflare Vectorize；未配置时读取 VULTRO_VECTORIZE 绑定。 */
  vectorize?: {
    index: VectorizeIndexLike;
    namespace?: string;
  };
  /** 自定义域名验证 / 绑定的 Cloudflare 配置；默认读取 VULTRO_CLOUDFLARE_*。 */
  cloudflare?: {
    apiToken?: string;
    accountId?: string;
    zoneId?: string;
    workerName?: string;
    databaseId?: string;
    aiGatewayId?: string;
    apiBase?: string;
  };
  /** 云团队 / 账单端点；默认读取 VULTRO_CLOUD_*。 */
  cloudAccount?: {
    teamName?: string;
    projectName?: string;
    billingUrl?: string;
    apiToken?: string;
  };
  /** JWT 校验配置；未配置时 ctx.auth.getUserIdentity() 返回 null。 */
  auth?: {
    jwksUri?: string;
    domain?: string;
    issuer?: string;
    audience?: string | string[];
  };
}

const TRANSACTOR_INSTANCE_NAME = "global";

/**
 * 创建一个完整的 Cloudflare 运行时组合。
 *
 * 返回值可以直接用于 Worker 入口：
 *
 * ```ts
 * const runtime = createRuntime({ schema, modules: { messages } });
 * export const { VultroDO, VultroSyncDO } = runtime;
 * export default runtime.worker;
 * ```
 */
export function createRuntime(options: VultroDOOptions) {
  /**
   * 事务 Durable Object。
   *
   * 每个 DO 实例拥有独立的 SQLite 存储，但当前 play 应用只使用一个
   * 名为 "global" 的实例，以获得全局有序的事务提交。
   */
  class VultroDO {
    private readonly runtime: Runtime;
    private readonly http: HttpApi;
    private readonly state: DurableObjectStateLike;
    private readonly env: RuntimeEnv;
    private readonly d1?: D1DeploymentStore;
    private readonly d1Direct?: D1CachedDocumentStore | ShardedAsyncDocumentStore;
    private readonly d1Mode: "none" | "snapshot" | "document";
    private readonly hyperdriveMode: boolean;
    /** 当前 deployment 的 SyncDO shard 数量。 */
    private readonly syncShardCount: number;
    /** shard 索引对应的 Cloudflare locationHint。 */
    private readonly syncRegions: SyncRegionHint[];
    /** 最近一次 fan-out 的 shard 状态；dashboard 展示用。 */
    private syncShardStatus: Array<{
      shard: number;
      name: string;
      ok: boolean;
      latestVersion?: number;
      connections?: number;
      error?: string;
    }> = [];
    /** D1 初始化 / 冷启动恢复完成的 Promise；fetch 前必须等待。 */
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

      if (!state.storage.sql) {
        throw new Error(
          "VultroDO requires a SQLite-backed Durable Object. Configure the export with storage: \"sqlite\".",
        );
      }

      // DO 的 `transactionSync` 不能作为一个裸函数传递，必须通过 storage 调用。
      const storage = state.storage;
      const transactionSync = storage.transactionSync
        ? <T>(fn: () => T): T => storage.transactionSync!(fn)
        : undefined;

      const sql = createDurableObjectSqlExecutor(state.storage.sql, transactionSync);

      const deploymentUrl =
        options.deploymentUrl ??
        (typeof env.VULTRO_DEPLOYMENT_URL === "string" && env.VULTRO_DEPLOYMENT_URL.trim()
          ? env.VULTRO_DEPLOYMENT_URL
          : undefined);

      // R2 绑定是可选的：没有配置时文件仍然存 DO SQLite，保持本地开发零配置。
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
        (typeof env.VULTRO_AUTH_JWKS_URI === "string" && env.VULTRO_AUTH_JWKS_URI.trim() !== "" ||
          typeof env.VULTRO_AUTH_DOMAIN === "string" && env.VULTRO_AUTH_DOMAIN.trim() !== ""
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
              audience: typeof env.VULTRO_AUTH_AUDIENCE === "string" ? env.VULTRO_AUTH_AUDIENCE : undefined,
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
              key:
                typeof env.VULTRO_D1_KEY === "string" ? env.VULTRO_D1_KEY : undefined,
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
      const hyperdriveClient =
        options.hyperdrive?.client ?? options.hyperdrive?.createClient?.(env);
      const mysqlClient =
        options.mysql?.client ?? options.mysql?.createClient?.(env);
      const directD1 =
        (d1Config !== undefined || shardedD1) &&
        (docstoreMode === "d1" || shardedD1);
      const hyperdriveMode =
        docstoreMode === "hyperdrive" && hyperdriveClient !== undefined;
      const mysqlMode = docstoreMode === "mysql" && mysqlClient !== undefined;
      this.hyperdriveMode = hyperdriveMode || mysqlMode;

      // Vectorize 优先使用 Worker binding；本地 cf dev 无法运行远程 binding
      // 时，可用 VULTRO_VECTORIZE_* + Cloudflare API token 走 HTTP 适配器。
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
              typeof (env.VULTRO_VECTORIZE_API_TOKEN ??
                env.VULTRO_CLOUDFLARE_API_TOKEN) === "string" &&
              typeof (env.VULTRO_VECTORIZE_ACCOUNT_ID ??
                env.VULTRO_CLOUDFLARE_ACCOUNT_ID) === "string"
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

      this.runtime = createRuntimeGraph({
        sql,
        schema: options.schema,
        modules: options.modules,
        components: options.components,
        ...(directD1
          ? {
              storeFactory: (schema) => {
                if (shardedD1) {
                  const store = new ShardedAsyncDocumentStore(schema, d1Shards);
                  (this as unknown as {
                    d1Direct?: D1CachedDocumentStore | ShardedAsyncDocumentStore;
                  }).d1Direct = store;
                  return store as unknown as DocumentStore;
                }
                const store = new D1CachedDocumentStore(schema, d1Config!.database);
                (this as unknown as { d1Direct?: D1CachedDocumentStore }).d1Direct = store;
                return store as unknown as DocumentStore;
              },
            }
          : {}),
        onCommit: (version) => {
          this.notifySync(version);
          // 快照模式才需要额外写穿；D1 直连模式已经由 store.flush() 落库。
          if (!directD1) this.scheduleD1Persist();
        },
        onSchedule: (runAt) => this.scheduleAlarm(runAt),
        deploymentUrl,
        r2,
        verifyToken,
        backend: directD1 ? "d1" : "sqlite",
        d1: directD1
          ? shardedD1
            ? d1Shards[0]
            : d1Config!.database
          : undefined,
        vectorize,
        hyperdrive:
          docstoreMode === "hyperdrive" && hyperdriveClient
            ? { client: hyperdriveClient }
            : undefined,
        mysql:
          docstoreMode === "mysql" && mysqlClient
            ? { client: mysqlClient }
            : undefined,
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

      if (directD1 || hyperdriveMode || mysqlMode) {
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
        // SQLite 模式同样需要恢复 usage limits / project settings /
        // execution logs 等内存缓存；这些服务的 load 在 SQLite 下是同步读，
        // 放进 ready 不会引入网络等待。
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

      // DO 可能在有 pending 任务的情况下被唤醒/重启：构造完成后恢复 alarm。
      this.scheduleAlarm(this.runtime.nextScheduledRun() ?? undefined);

      // Dashboard 配置优先级：显式 options > 环境变量 > 默认值。
      // 生产环境建议设置 VULTRO_ADMIN_TOKEN，或设置
      // VULTRO_DASHBOARD_READ_ONLY=true 只暴露只读视图。
      // VULTRO_DASHBOARD_ORIGINS 用逗号分隔独立前端的 origin；未配置时
      // 只允许本地 dev server（http://localhost:5174）。
      const dashboardOrigins =
        typeof env.VULTRO_DASHBOARD_ORIGINS === "string"
          ? env.VULTRO_DASHBOARD_ORIGINS.split(",")
              .map((origin) => origin.trim())
              .filter(Boolean)
          : undefined;

      const envDashboard: DashboardOptions = {
        adminToken:
          typeof env.VULTRO_ADMIN_TOKEN === "string"
            ? env.VULTRO_ADMIN_TOKEN
            : undefined,
        readOnly: env.VULTRO_DASHBOARD_READ_ONLY === "true",
        enabled: env.VULTRO_DASHBOARD !== "false",
        allowedOrigins: dashboardOrigins,
      };
      const dashboardOptions = { ...envDashboard, ...options.dashboard };
      this.http = createHttpApi(this.runtime, {
        dashboard: new DashboardService(this.runtime, {
          ...dashboardOptions,
          backends: () => this.backendStatus(),
          syncShards: () => this.syncShardsStatus(),
          persistD1: () => this.persistD1Now(),
          restoreD1: () => this.restoreD1Now(),
        }),
        adminToken: dashboardOptions.adminToken,
      });
    }

    /**
     * 所有 HTTP 请求都交给 http API 处理。
     *
     * 这里同时承载公开路由与 `/internal/*` 路由：
     * - 公开路由由 Worker 转发而来；
     * - 内部路由只由 VultroSyncDO 通过 Service Binding / DO stub 调用。
     */
    async fetch(request: Request): Promise<Response> {
      await this.ready;
      const response = await this.http(request);
      // query 不触发 flushBackends；在返回响应前统一把执行日志写入
      // SQLite / D1，保证 DO 重启后 Project Usage 和 usage limits 不归零。
      await this.runtime.flushExecutionLogs();
      return response;
    }

    /**
     * DO alarm：执行到点的计划任务，并设置下一个 alarm。
     *
     * Cloudflare 会在 alarm() resolve 后按 setAlarm 的设置继续调度；这里必须
     * 显式等待 setAlarm 完成，否则可能在任务还没写回前就进入空闲。
     */
    async alarm(): Promise<void> {
      await this.ready;
      const { nextRunAt } = await this.runtime.runDueScheduledJobs();
      await this.runtime.flushExecutionLogs();
      if (nextRunAt !== null) await this.setAlarmAt(nextRunAt);
    }

    /**
     * D1 冷启动恢复：只有本地 DO SQLite 没有任何文档时才覆盖，
     * 避免旧快照回滚已经更新的本地事务。
     */
    private async hydrateFromD1(): Promise<void> {
      if (this.d1Direct || this.hyperdriveMode) {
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
        // D1 短暂不可用时不要阻止 DO 启动；本地 SQLite 仍然可以服务请求。
        console.error("[vultro] D1 hydrate failed:", error);
      }
    }

    /** 每次提交后把最新快照写穿到 D1，串行执行避免旧快照覆盖新快照。 */
    private scheduleD1Persist(): void {
      if (!this.d1) return;
      const task = this.persistQueue.then(async () => {
        const snapshot = await this.runtime.snapshots.export("d1");
        this.d1Summary = await this.d1!.save(snapshot);
      });
      this.persistQueue = task.catch(() => undefined);
      this.state.waitUntil?.(task);
    }

    /** Dashboard / 运维脚本调用：立即写一次 D1。 */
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

    /** 从 D1 恢复当前 deployment（破坏性，仅 dashboard 写模式开放）。 */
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

    /** Dashboard backend 状态：SQLite 永远可用，R2 / D1 取决于绑定。 */
    async backendStatus(): Promise<Record<string, unknown>> {
      await this.ready;
      this.d1Summary = this.d1 ? await this.d1.summary() : null;
      return {
        sql: { kind: "durable-object-sqlite", configured: true },
        r2: { configured: this.runtime.storage.r2Enabled },
        d1: {
          configured: this.d1Mode !== "none",
          mode: this.d1Mode,
          summary: this.d1Summary,
        },
      };
    }

    /** 设置 alarm；未提供 runAt 时什么都不做。 */
    private scheduleAlarm(runAt: number | undefined): void {
      if (runAt === undefined) return;
      const promise = this.setAlarmAt(runAt);
      this.state.waitUntil?.(promise);
    }

    private async setAlarmAt(runAt: number): Promise<void> {
      const storage = this.state.storage;
      if (!storage.setAlarm) return;
      try {
        // 已经有一个更早的 alarm 时不要把它推迟。
        if (storage.getAlarm) {
          const existing = await storage.getAlarm.call(storage);
          if (existing !== null && existing <= runAt) return;
        }
        await storage.setAlarm.call(storage, Math.max(runAt, Date.now()));
      } catch (error) {
        // alarm 设置失败不应该影响 mutation 本身；下次 DO 启动会再次恢复。
        console.error("Failed to schedule VultroDO alarm:", error);
      }
    }

    /**
     * 提交后通知同步层。
     *
     * 使用 `waitUntil` 让通知在响应返回后继续执行，避免 mutation 的
     * 延迟受到 WebSocket 广播影响；同时避免 SyncDO 与 VultroDO 之间
     * 因为同步等待而产生循环依赖。
     */
    private notifySync(version: number): void {
      const namespace = this.env.VULTRO_SYNC_DO as DurableObjectNamespaceLike | undefined;
      if (!namespace) return;
      const promise = (async () => {
        const map = await resolveSyncShardMapFromEnv(
          this.env as Record<string, unknown>,
        );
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
     * 把每个 shard 的连接数上报给 global-auto Coordinator。
     *
     * Coordinator 会写入 KV shard map；Worker 下一次同步请求就会使用新 map。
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
        | DurableObjectNamespaceLike
        | undefined;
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

    /** Dashboard：查询每个 shard 的 /health，确认版本是否已经传播。 */
    async syncShardsStatus(): Promise<Record<string, unknown>> {
      const namespace = this.env.VULTRO_SYNC_DO as DurableObjectNamespaceLike | undefined;
      const map = await resolveSyncShardMapFromEnv(
        this.env as Record<string, unknown>,
      );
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
   * 同步 Durable Object。
   *
   * 负责保存每个 WebSocket 连接的订阅集合，并在数据变更后重新执行 query。
   * 连接状态保存在内存中：标准 WebSocket API 下 DO 会随连接保持存活；
   * 如果未来需要 Hibernation，需要把连接状态持久化到 storage。
   */
  class VultroSyncDO {
    private readonly state: DurableObjectStateLike;
    private readonly env: RuntimeEnv;
    private readonly connections = new Map<string, SyncConnection>();
    private latestVersion = 0;
    private versionPromise?: Promise<number>;
    private nextConnectionId = 1;
    private readonly adminToken?: string;
    /** 保活定时器；连接全部关闭后会清理。 */
    private pingTimer: ReturnType<typeof setInterval> | undefined;

    constructor(state: DurableObjectStateLike, env: RuntimeEnv) {
      this.state = state;
      this.env = env;
      this.adminToken =
        typeof env.VULTRO_ADMIN_TOKEN === "string" && env.VULTRO_ADMIN_TOKEN
          ? env.VULTRO_ADMIN_TOKEN
          : undefined;
    }

    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);

      if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        return this.acceptWebSocket(request);
      }

      if (url.pathname === "/notify") {
        const body = (await request.json()) as { version?: number };
        const version = Number(body.version ?? 0);
        if (version > this.latestVersion) this.latestVersion = version;
        await this.broadcast(version);
        return Response.json({
          ok: true,
          connections: this.connections.size,
          latestVersion: this.latestVersion,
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
          connections: this.connections.size,
          latestVersion: this.latestVersion,
        });
      }

      return new Response("Not found", { status: 404 });
    }

    /** DO 的 alarm：定期给客户端发送 Ping，避免连接因 60 秒无消息被客户端主动断开。 */
    async alarm(): Promise<void> {
      for (const connection of this.connections.values()) {
        this.send(connection, { type: "Ping" });
      }
      this.schedulePing();
    }

    // ------------------------------------------------------------------------
    // WebSocket 生命周期
    // ------------------------------------------------------------------------

    private acceptWebSocket(request: Request): Response {
      const pair = new (globalThis as any).WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      server.accept();

      const connection: SyncConnection = {
        id: `conn_${this.nextConnectionId++}`,
        ws: server,
        connected: false,
        closed: false,
        version: initialVersion(),
        queries: new Map(),
        messageQueue: Promise.resolve(),
        sendQueue: Promise.resolve(),
        lastSeen: Date.now(),
        allowSystem: false,
        local: isLocalHost(new URL(request.url).hostname),
      };
      this.connections.set(connection.id, connection);
      this.ensurePingTimer();

      server.addEventListener("message", (event: MessageEvent) => {
        connection.lastSeen = Date.now();
        const raw = dataToString(event.data);
        // 同一个连接的消息必须串行处理：ModifyQuerySet 与 Mutation
        // 共享版本状态，并发处理会导致版本号交错。
        const run = () =>
          this.handleClientMessage(connection, raw).catch((error) => {
            this.send(connection, {
              type: "FatalError",
              error: error instanceof Error ? error.message : String(error),
            });
            this.closeConnection(connection);
          });
        connection.messageQueue = connection.messageQueue.then(run, run);
      });

      server.addEventListener("close", () => this.closeConnection(connection));
      server.addEventListener("error", () => this.closeConnection(connection));

      this.schedulePing();
      return new Response(null, { status: 101, webSocket: client } as ResponseInit);
    }

    private closeConnection(connection: SyncConnection): void {
      if (connection.closed) return;
      connection.closed = true;
      this.connections.delete(connection.id);
      try {
        connection.ws.close();
      } catch {
        // 已经关闭时忽略。
      }
      if (this.connections.size === 0) {
        this.stopPingTimer();
        const deleteAlarm = this.state.storage.deleteAlarm;
        if (deleteAlarm) {
          void deleteAlarm.call(this.state.storage).catch(() => {
            // 某些测试环境没有 alarm 支持，忽略即可。
          });
        }
      }
    }

    /**
     * 保活。
     *
     * Convex 客户端超过 60 秒收不到任何服务端消息会主动断开（InactiveServer）。
     * 对长时间没有数据变化的订阅来说，必须由服务端定期发送 Ping。
     *
     * 这里同时使用 `setInterval` 和 DO alarm：
     * - `setInterval` 在本地 dev / 长时间存活的 DO 中最直接；
     * - alarm 作为兜底，在定时器被清理或 DO 被唤醒后仍能恢复保活。
     */
    private ensurePingTimer(): void {
      if (this.pingTimer !== undefined) return;
      this.pingTimer = setInterval(() => {
        if (this.connections.size === 0) {
          this.stopPingTimer();
          return;
        }
        for (const connection of this.connections.values()) {
          this.send(connection, { type: "Ping" });
        }
      }, 25_000);
    }

    private stopPingTimer(): void {
      if (this.pingTimer === undefined) return;
      clearInterval(this.pingTimer);
      this.pingTimer = undefined;
    }

    private schedulePing(): void {
      const setAlarm = this.state.storage.setAlarm;
      if (!setAlarm || this.connections.size === 0) return;
      void setAlarm.call(this.state.storage, Date.now() + 30_000).catch(() => {
        // 某些测试环境没有 alarm 支持，忽略即可。
      });
    }

    // ------------------------------------------------------------------------
    // 客户端消息
    // ------------------------------------------------------------------------

    private async handleClientMessage(connection: SyncConnection, raw: string): Promise<void> {
      let message: ClientMessage;
      try {
        message = JSON.parse(raw) as ClientMessage;
      } catch {
        this.send(connection, { type: "FatalError", error: "Invalid JSON message" });
        return;
      }
      if (connection.closed) return;

      switch (message.type) {
        case "Connect":
          // 客户端每次（重）连都会把本地 RemoteQuerySet 版本重置为 0/0/0，
          // 因此服务端也必须从初始版本重新开始。
          connection.connected = true;
          connection.sessionId = message.sessionId;
          connection.version = initialVersion();
          return;

        case "ModifyQuerySet":
          await this.handleModifyQuerySet(connection, message);
          return;

        case "Mutation":
          await this.handleMutation(connection, message);
          return;

        case "Action":
          await this.handleAction(connection, message);
          return;

        case "Authenticate":
          await this.handleAuthenticate(connection, message);
          return;

        case "Event":
          // 客户端事件（例如网络恢复）不需要服务端处理。
          return;

        default:
          return;
      }
    }

    /**
     * 处理订阅集合变更。
     *
     * 客户端会在 `ModifyQuerySet` 里同时携带 baseVersion/newVersion：
     * - baseVersion 是它认为的服务端当前版本；
     * - newVersion 是变更后的版本。
     *
     * 服务端返回的 Transition 必须满足 startVersion == 客户端本地版本，
     * endVersion.querySet == newVersion。
     */
    private async handleModifyQuerySet(
      connection: SyncConnection,
      message: ModifyQuerySetMessage,
    ): Promise<void> {
      const startVersion = { ...connection.version };
      const modifications: QueryResultModification[] = [];
      const added: Array<{
        queryId: number;
        path: string;
        args: unknown[];
        componentPath?: string;
      }> = [];

      for (const modification of message.modifications) {
        if (modification.type === "Add") {
          const entry = {
            queryId: modification.queryId,
            path: modification.udfPath,
            args: Array.isArray(modification.args) ? modification.args : [],
            ...(modification.componentPath
              ? { componentPath: modification.componentPath }
              : {}),
          };
          connection.queries.set(modification.queryId, entry);
          added.push(entry);
        } else if (modification.type === "Remove") {
          connection.queries.delete(modification.queryId);
          modifications.push({ type: "QueryRemoved", queryId: modification.queryId });
        }
      }

      // 新增的 query 只需执行一次；已有的 query 会在下一次 broadcast 时刷新。
      if (added.length > 0) {
        const results = await this.runQueries(
          added,
          connection.identity,
          connection.allowSystem,
        );
        for (const result of results) {
          if (result.ok) {
            modifications.push({
              type: "QueryUpdated",
              queryId: result.id,
              value: result.value,
              logLines: [],
            });
          } else {
            modifications.push({
              type: "QueryFailed",
              queryId: result.id,
              errorMessage: result.errorMessage ?? "Query failed",
              errorData: result.errorData,
              logLines: [],
            });
          }
        }
      }

      const latest = await this.getLatestVersion();
      const querySetVersion = Math.max(message.newVersion, startVersion.querySet);
      await this.enqueueSend(connection, () =>
        this.sendTransition(connection, modifications, latest, querySetVersion),
      );

      // 如果客户端提交的 baseVersion 与服务端不一致，通常是重连后的
      // 旧消息。这里不主动断开：下一条 Transition 会从当前版本继续。
    }

    /**
     * 处理 WebSocket mutation。
     *
     * 顺序非常重要：
     * 1. 先发送 MutationResponse（带提交时间戳）；
     * 2. 再广播 Transition（endVersion.ts >= 提交时间戳）。
     *
     * 客户端在收到 MutationResponse 后会把请求标记为 Completed，
     * 等到 Transition 的时间戳追上时才真正 resolve mutation Promise。
     */
    private async handleMutation(
      connection: SyncConnection,
      message: Extract<ClientMessage, { type: "Mutation" }>,
    ): Promise<void> {
      try {
        // 走公开 mutation 路由，确保客户端不能通过 WebSocket 调用 internal 函数。
        // `x-vultro-notify: false` 表示由 SyncDO 自己广播，避免重复通知。
        const result = await this.callTransactor(
          "/internal/public-mutation",
          {
            path: message.udfPath,
            args: message.args,
            componentPath: message.componentPath,
            identity: connection.identity,
            allowSystem: connection.allowSystem,
          },
          { "x-vultro-notify": "false" },
        );

        const body = (await result.json()) as {
          status: "success" | "error";
          value?: unknown;
          version?: number;
          errorMessage?: string;
          errorData?: unknown;
          logLines?: string[];
        };

        if (body.status === "success") {
          const version = Number(body.version ?? 0);
          if (version > this.latestVersion) this.latestVersion = version;
          const response: MutationResponseMessage = {
            type: "MutationResponse",
            requestId: message.requestId,
            success: true,
            result: body.value,
            logLines: body.logLines ?? [],
            ts: encodeU64(version),
          };
          await this.enqueueSend(connection, () => this.send(connection, response));
          // 广播会重新执行所有连接的订阅，同时推进版本号。
          await this.broadcast(version);
        } else {
          const response: MutationResponseMessage = {
            type: "MutationResponse",
            requestId: message.requestId,
            success: false,
            result: body.errorMessage ?? "Mutation failed",
            errorData: body.errorData,
            logLines: body.logLines ?? [],
          };
          await this.enqueueSend(connection, () => this.send(connection, response));
        }
      } catch (error) {
        const serialized = serializeError(error);
        const response: MutationResponseMessage = {
          type: "MutationResponse",
          requestId: message.requestId,
          success: false,
          result: serialized.errorMessage,
          errorData: serialized.errorData,
          logLines: [],
        };
        await this.enqueueSend(connection, () => this.send(connection, response));
      }
    }

    private async handleAction(
      connection: SyncConnection,
      message: Extract<ClientMessage, { type: "Action" }>,
    ): Promise<void> {
      try {
        // 同样走公开 action 路由，internal action 不可从客户端触发。
        const result = await this.callTransactor("/internal/public-action", {
          path: message.udfPath,
          args: message.args,
          componentPath: message.componentPath,
          identity: connection.identity,
          allowSystem: connection.allowSystem,
        });
        const body = (await result.json()) as {
          status: "success" | "error";
          value?: unknown;
          errorMessage?: string;
          errorData?: unknown;
          logLines?: string[];
        };
        const response: ActionResponseMessage =
          body.status === "success"
            ? {
                type: "ActionResponse",
                requestId: message.requestId,
                success: true,
                result: body.value,
                logLines: body.logLines ?? [],
              }
            : {
                type: "ActionResponse",
                requestId: message.requestId,
                success: false,
                result: body.errorMessage ?? "Action failed",
                errorData: body.errorData,
                logLines: body.logLines ?? [],
              };
        await this.enqueueSend(connection, () => this.send(connection, response));
      } catch (error) {
        const serialized = serializeError(error);
        const response: ActionResponseMessage = {
          type: "ActionResponse",
          requestId: message.requestId,
          success: false,
          result: serialized.errorMessage,
          errorData: serialized.errorData,
          logLines: [],
        };
        await this.enqueueSend(connection, () => this.send(connection, response));
      }
    }

    /**
     * 认证。
     *
     * 当前实现不验证 JWT 签名，只按协议确认身份版本，使官方客户端能正常
     * 完成认证流程。生产环境应在此处接入 JWKS 校验后再注入身份。
     */
    private async handleAuthenticate(
      connection: SyncConnection,
      message: Extract<ClientMessage, { type: "Authenticate" }>,
    ): Promise<void> {
      const latest = await this.getLatestVersion();
      let identity: unknown;

      if (message.tokenType === "Admin") {
        connection.identity = undefined;
        connection.allowSystem =
          connection.local === true ||
          (this.adminToken !== undefined && message.value === this.adminToken);
        const identityVersion = Math.max(
          connection.version.identity,
          message.baseVersion + 1,
        );
        await this.enqueueSend(connection, () =>
          this.sendTransition(
            connection,
            [],
            latest,
            connection.version.querySet,
            identityVersion,
          ),
        );
        return;
      }
      connection.allowSystem = false;

      if (message.tokenType === "User" && typeof message.value === "string") {
        try {
          const response = await this.callTransactor("/internal/authenticate", {
            token: message.value,
          });
          const body = (await response.json()) as {
            identity?: unknown;
            authEnabled?: boolean;
          };
          identity = body.identity ?? undefined;
          if (body.authEnabled === false) {
            // 服务端没有配置 auth：按匿名连接处理，不向客户端抛 AuthError。
            connection.identity = undefined;
            const identityVersion = Math.max(
              connection.version.identity,
              message.baseVersion + 1,
            );
            await this.enqueueSend(connection, () =>
              this.sendTransition(
                connection,
                [],
                latest,
                connection.version.querySet,
                identityVersion,
              ),
            );
            return;
          }
        } catch {
          identity = undefined;
        }
        if (!identity) {
          const error: AuthErrorServerMessage = {
            type: "AuthError",
            error: "Invalid authentication token",
            baseVersion: message.baseVersion,
            authUpdateAttempted: true,
          };
          await this.enqueueSend(connection, () => this.send(connection, error));
          return;
        }
      }

      connection.identity = identity;
      const identityVersion = Math.max(
        connection.version.identity,
        message.baseVersion + 1,
      );
      await this.enqueueSend(connection, () =>
        this.sendTransition(
          connection,
          [],
          latest,
          connection.version.querySet,
          identityVersion,
        ),
      );
    }

    // ------------------------------------------------------------------------
    // 订阅刷新与广播
    // ------------------------------------------------------------------------

    /**
     * 数据变更后刷新所有连接的订阅。
     *
     * 为了简单，这里每次都会重跑连接的全部 query，并把结果全部下发给客户端。
     * 客户端会自行做结果比较，因此重复值不会造成错误；如果后续需要优化，
     * 可以在连接上缓存上一次的 JSON 值，只发送发生变化的 query。
     */
    private async broadcast(version: number): Promise<void> {
      if (version > this.latestVersion) this.latestVersion = version;
      for (const connection of [...this.connections.values()]) {
        if (!connection.connected || connection.closed) continue;
        const queries = [...connection.queries.values()];
        const modifications: QueryResultModification[] = [];

        if (queries.length > 0) {
          try {
            const results = await this.runQueries(
              queries,
              connection.identity,
              connection.allowSystem,
            );
            for (const result of results) {
              if (result.ok) {
                modifications.push({
                  type: "QueryUpdated",
                  queryId: result.id,
                  value: result.value,
                  logLines: [],
                });
              } else {
                modifications.push({
                  type: "QueryFailed",
                  queryId: result.id,
                  errorMessage: result.errorMessage ?? "Query failed",
                  errorData: result.errorData,
                  logLines: [],
                });
              }
            }
          } catch (error) {
            for (const query of queries) {
              const serialized = serializeError(error);
              modifications.push({
                type: "QueryFailed",
                queryId: query.queryId,
                errorMessage: serialized.errorMessage,
                errorData: serialized.errorData,
                logLines: [],
              });
            }
          }
        }

        // 即使没有订阅，也要下发一个空 Transition 推进 ts；
        // 客户端需要它来 resolve 刚刚完成的 mutation。
        await this.enqueueSend(connection, () =>
          this.sendTransition(connection, modifications, version),
        );
      }
    }

    /**
     * 发送 Transition。
     *
     * 该方法本身在发送队列中执行，因此 `connection.version` 的读取与更新
     * 不会与其他发送任务交错。
     */
    private sendTransition(
      connection: SyncConnection,
      modifications: QueryResultModification[],
      timestamp: number,
      querySetVersion?: number,
      identityVersion?: number,
    ): void {
      if (connection.closed) return;
      const startVersion = { ...connection.version };
      const endVersion: SyncVersion = {
        querySet: Math.max(querySetVersion ?? startVersion.querySet, startVersion.querySet),
        ts: encodeU64(Math.max(timestamp, decodeU64(startVersion.ts))),
        identity: Math.max(identityVersion ?? startVersion.identity, startVersion.identity),
      };
      const transition: TransitionMessage = {
        type: "Transition",
        startVersion,
        endVersion,
        modifications,
      };
      this.send(connection, transition);
      connection.version = endVersion;
    }

    // ------------------------------------------------------------------------
    // 与 VultroDO 的通信
    // ------------------------------------------------------------------------

    private async runQueries(
      queries: Array<{
        queryId: number;
        path: string;
        args: unknown[];
        componentPath?: string;
      }>,
      identity?: unknown,
      allowSystem?: boolean,
    ): Promise<
      Array<{
        id: number;
        ok: boolean;
        value?: unknown;
        errorMessage?: string;
        errorData?: unknown;
      }>
    > {
      const response = await this.callTransactor("/internal/query-batch", {
        identity,
        allowSystem: allowSystem ?? false,
        queries: queries.map((query) => ({
          id: query.queryId,
          path: query.path,
          args: query.args,
          componentPath: query.componentPath,
        })),
      });
      const body = (await response.json()) as {
        results?: Array<{
          id: number;
          ok: boolean;
          value?: unknown;
          errorMessage?: string;
          errorData?: unknown;
        }>;
      };
      return Array.isArray(body.results) ? body.results : [];
    }

    private async getLatestVersion(): Promise<number> {
      if (this.latestVersion > 0) return this.latestVersion;
      if (!this.versionPromise) {
        this.versionPromise = this.callTransactor("/internal/version", undefined)
          .then(async (response) => {
            const body = (await response.json()) as { version?: number };
            const version = Number(body.version ?? 0);
            if (version > this.latestVersion) this.latestVersion = version;
            return this.latestVersion;
          })
          .catch(() => this.latestVersion)
          .finally(() => {
            this.versionPromise = undefined;
          });
      }
      return this.versionPromise;
    }

    private async callTransactor(
      path: string,
      body: unknown,
      headers: Record<string, string> = {},
    ): Promise<Response> {
      const namespace = this.env.VULTRO_DO as DurableObjectNamespaceLike | undefined;
      if (!namespace) {
        throw new Error("VULTRO_DO binding is missing; cannot execute functions");
      }
      const stub = namespace.get(namespace.idFromName(TRANSACTOR_INSTANCE_NAME));
      const init: RequestInit = {
        method: body === undefined ? "GET" : "POST",
        headers: { "content-type": "application/json", ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      };
      const response = await stub.fetch(new Request(`https://do.internal${path}`, init));
      if (!response.ok && response.status !== 560) {
        throw new Error(`VultroDO ${path} failed with HTTP ${response.status}`);
      }
      return response;
    }

    // ------------------------------------------------------------------------
    // 发送工具
    // ------------------------------------------------------------------------

    private send(connection: SyncConnection, message: ServerMessage): void {
      if (connection.closed) return;
      try {
        connection.ws.send(JSON.stringify(message));
      } catch {
        this.closeConnection(connection);
      }
    }

    private enqueueSend(connection: SyncConnection, task: () => void): Promise<void> {
      const run = () => {
        try {
          task();
        } catch (error) {
          this.closeConnection(connection);
          throw error;
        }
      };
      connection.sendQueue = connection.sendQueue.then(run, run);
      return connection.sendQueue;
    }
  }

  return {
    VultroDO,
    VultroSyncDO,
    /** Worker 默认导出，见 worker.ts。 */
    worker: createRuntimeWorker(
      resolveSyncShardCount(options.sync?.shards, 1),
      options.sync?.regions ?? [],
      {
        countryMap: options.sync?.countryMap,
        regionMap: options.sync?.regionMap,
        defaultRegion: options.sync?.defaultRegion,
        useColoAsRegion: options.sync?.useColoAsRegion,
      },
    ),
  };
}

/** WebSocket 事件数据可能是 string / ArrayBuffer / TypedArray。 */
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

/** 判断 hostname 是否为本机；本地 dashboard 的 Admin 连接默认受信。 */
function isLocalHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "0.0.0.0" ||
    hostname === "::1" ||
    hostname.endsWith(".localhost")
  );
}
