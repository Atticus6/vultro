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

interface VultroDOOptions {
  schema?: unknown;
  modules: Record<string, unknown>;
  /**
   * deployment 的公开地址，用于存储 URL / 上传 URL。
   * 未配置时读取 `VULTRO_DEPLOYMENT_URL`，再退化为相对路径。
   */
  deploymentUrl?: string;
  /**
   * 给 Worker 的所有路由加统一前缀，例如 `"/v"`。
   *
   * 只在 **Worker 的 handler 层**剥离前缀再转发，内核（HTTP API、同步
   * 协议、`/_storage/*`）看到的仍然是原来的路径——所以 Convex 客户端的
   * 请求格式、上传 / 下载 URL、系统 UDF 都不需要任何改动。
   *
   * 用途：同一域名下挂多个 deployment / 与其他服务共用一个 Worker。
   *
   * 配了之后 `ctx.storage.getUrl()` / `generateUploadUrl()` 返回的地址会
   * 自动带上前缀，应用不需要手动拼接。
   */
  prefix?: string;
  /** 挂载的 Convex components（显式传入 schema + modules）。 */
  components?: Record<string, ComponentDefinitionInput>;
  /**
   * 文件存储工厂；通常由配置里的 `storage: r2Storage()` 生成入口注入。
   * 省略时默认 DO SQLite / D1 + R2。
   */
  storage?: StorageFactory;
  /**
   * 文件字节后端（任意 `BlobStore`，例如 S3）。
   *
   * 与 `r2` 二选一，优先使用 `blobs`。Cloudflare 上通常直接用 R2；
   * 需要把文件写到外部 S3 时传这个。
   */
  blobs?: BlobStore;
  /** R2 文件内容后端；未配置时读取 `VULTRO_R2` 绑定。 */
  r2?: R2StorageOptions;
  /** D1 deployment 持久化；未配置时读取 `VULTRO_D1` 绑定。 */
  d1?: { database: D1DatabaseLike; key?: string };
  /** sharded docstore 的 D1 数据库列表；也可通过 VULTRO_D1_SHARD_COUNT 推导。 */
  d1Shards?: D1DatabaseLike[];
  /** sharded docstore 的 shard 数量；绑定名为 VULTRO_D1_0..N-1。 */
  d1ShardCount?: number;
  /** Postgres 文档存储 client（由应用 / 自定义入口注入）。 */
  postgres?: {
    client?: PostgresClientLike;
    createClient?: (env: RuntimeEnv) => PostgresClientLike;
  };
  /** MySQL 文档存储 client（由应用 / 自定义入口注入）。 */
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
  docstore?: "sqlite" | "d1" | "sharded" | "postgres" | "mysql";
  /** 文档存储后端包选择器；提供后优先于 `docstore` / `storeFactory`。 */
  docStore?: DocStoreBackend;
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
 * createRuntime 返回的 Durable Object 构造函数契约。
 *
 * 匿名 class 的私有字段不能出现在 `.d.ts` 中（TS4094）；对外只需要
 * `fetch`，因此用显式接口描述构造签名与公开方法。
 */
export interface VultroDurableObjectClass {
  new (
    state: DurableObjectStateLike,
    env: RuntimeEnv,
  ): {
    fetch(request: Request): Promise<Response>;
  };
}

/** createRuntime 的返回结构：两个 DO 类与默认 Worker handler。 */
export interface VultroRuntime {
  VultroDO: VultroDurableObjectClass;
  VultroSyncDO: VultroDurableObjectClass;
  worker: ReturnType<typeof createRuntimeWorker>;
}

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
export function createRuntime(options: VultroDOOptions): VultroRuntime {
  /**
   * 事务 Durable Object。
   *
   * 每个 DO 实例拥有独立的 SQLite 存储，但当前 play 应用只使用一个
   * 名为 "global" 的实例，以获得全局有序的事务提交。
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
    /** 当前 deployment 的 SyncDO shard 数量。 */
    private readonly syncShardCount: number;
    /** shard 索引对应的 Cloudflare locationHint。 */
    private readonly syncRegions: SyncRegionHint[];
    /**
     * 是否把进入本 DO 的 HTTP 请求都当作「本机受信」。
     *
     * DO 收到的请求是 Worker 转发来的，`request.url` 的 hostname 来自
     * 客户端可伪造的 Host 头，**不能**用它判断来源（实测伪造
     * `Host: localhost` 即可绕过 admin token 读取 `/api/json_schemas`）。
     *
     * 默认不受信；本地 dev 由 vite 插件注入该变量（生产构建不含）
     * （本地开发）才放开。
     */
    private readonly trustLocalhost: boolean;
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
      // dev 模式由 vite 插件注入 "true"；生产构建不含该变量。
      this.trustLocalhost = env.VULTRO_TRUST_LOCALHOST === "true";

      if (!state.storage.sql) {
        throw new Error(
          'VultroDO requires a SQLite-backed Durable Object. Configure the export with storage: "sqlite".',
        );
      }

      // DO 的 `transactionSync` 不能作为一个裸函数传递，必须通过 storage 调用。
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
      // 配了路由前缀时，`ctx.storage.getUrl()` 返回的地址也要带上它，
      // 否则下载 / 上传 URL 不会经过 Worker。应用不需要手动拼。
      const deploymentUrl = appendPrefix(rawDeploymentUrl, options.prefix);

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
      // 外部 SQL 的 client 必须由应用注入：驱动（pg / mysql2）只装在使用外部
      // 数据库的 app 里，SQLite / D1 部署不需要这些依赖也不会打进 Worker。
      const postgresClient =
        options.postgres?.client ?? options.postgres?.createClient?.(env);
      const mysqlClient = options.mysql?.client ?? options.mysql?.createClient?.(env);
      const directD1 =
        (d1Config !== undefined || shardedD1) && (docstoreMode === "d1" || shardedD1);
      // 文件存储：DO SQLite（或 D1）+ R2。SQL / D1 / 前缀由 Runtime 通过
      // StorageContext 注入；这里只选择字节后端。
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
          `docstore: "${docstoreMode}" 需要注入 client；请在自定义 Worker 入口用 ` +
            `createRuntime({ postgres: { createClient: (env) => new Client(...) } }) ` +
            `或 mysql: { createClient } 提供，并在该 app 安装 pg / mysql2。`,
        );
      }
      const mysqlMode = wantsMysql && mysqlClient !== undefined;
      this.externalSqlMode = wantsPostgres || mysqlMode;
      // 只有 sqlite 是 CF 的默认后端；Postgres / MySQL 必须通过
      // `docStore: pgStore()` / `mysqlStore()` 从配置传入。
      const docStore =
        options.docStore ??
        (docstoreMode === undefined || docstoreMode === "sqlite"
          ? sqliteStore()
          : undefined);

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

      // 驱动器要在 Runtime 之后创建（它回调 runDueScheduledJobs），但构造
      // 期间的 onSchedule 也要有稳定的转发目标，所以先用闭包捕获变量。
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
          // 快照模式才需要额外写穿；D1 直连模式已经由 store.flush() 落库。
          if (!directD1) this.scheduleD1Persist();
        },
        onSchedule: (runAt) => {
          void alarmScheduler?.schedule(runAt);
        },
        deploymentUrl,
        // 相对存储 URL 需要带前缀；deploymentUrl 为 undefined 时由 core 拼接。
        prefix: options.prefix,
        // R2 / S3 等 Storage 后端从 env 读取绑定与凭据。
        env: env as unknown as Record<string, unknown>,
        // 默认 DO SQLite / D1 + R2；自定义 blobs 在工厂内部优先。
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

      // DO 可能在有 pending 任务的情况下被唤醒/重启：数据恢复完成后从
      // `_vultro_crons` / `_vultro_scheduled_jobs` 重新设置 alarm。
      // D1 直连模式要等 `ready` 里的 loadBackends 完成，否则可能漏掉
      // D1 中已有、但还没进入内存的 pending 任务。
      void this.ready
        .then(() => {
          this.scheduler.start();
        })
        .catch((error) => {
          console.error("[vultro] failed to restore scheduler alarm:", error);
        });

      // 系统 UDF（`_system/frontend/*`）的 admin token。
      // 设置 `VULTRO_ADMIN_TOKEN` 后，只有携带
      // `Authorization: Convex <token>` 的请求才能调用。
      //
      // 未设置时**不再**按 localhost 放行：请求的 hostname 来自可伪造的
      // Host 头。本地 dev 由 vite 插件注入该变量
      // （见 `fetch()` 里的 `local`）。
      const adminToken =
        typeof env.VULTRO_ADMIN_TOKEN === "string" && env.VULTRO_ADMIN_TOKEN
          ? env.VULTRO_ADMIN_TOKEN
          : undefined;
      this.http = createHttpApi(this.runtime, { adminToken });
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
      // `local` 只能来自部署配置，不能从请求的 Host 头推断。
      const response = await this.http(request, { local: this.trustLocalhost });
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
      // fire() 内部执行 runDueScheduledJobs；执行完 Runtime 会通过
      // onSchedule 回调 schedule()，设置下一次 alarm。
      await this.scheduler.fire();
      await this.runtime.flushExecutionLogs();
    }

    /**
     * D1 冷启动恢复：只有本地 DO SQLite 没有任何文档时才覆盖，
     * 避免旧快照回滚已经更新的本地事务。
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

    /** Dashboard backend 状态：SQLite 永远可用，字节后端 / D1 取决于配置。 */
    async backendStatus(): Promise<Record<string, unknown>> {
      await this.ready;
      this.d1Summary = this.d1 ? await this.d1.summary() : null;
      // `blobstore` 是具体类型（`r2` / `s3` / `local` / false）；
      // `r2` 字段保留给已有的 dashboard 代码，语义变成「有外部字节后端」。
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

    /** Dashboard：查询每个 shard 的 /health，确认版本是否已经传播。 */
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
   * 同步 Durable Object。
   *
   * 负责保存每个 WebSocket 连接的订阅集合，并在数据变更后重新执行 query。
   * 连接状态保存在内存中：标准 WebSocket API 下 DO 会随连接保持存活；
   * 如果未来需要 Hibernation，需要把连接状态持久化到 storage。
   */
  /**
   * 同步 Durable Object。
   *
   * 这里只保留 Cloudflare 专属的部分：WebSocket 握手（`WebSocketPair`）、
   * DO alarm 调度、以及通过 DO binding 调用事务器。订阅 / 广播 / 认证的
   * 协议逻辑全部在 `SyncEngine` 里，与 Bun 运行时共用同一份实现。
   */
  class VultroSyncDO {
    private readonly state: DurableObjectStateLike;
    private readonly env: RuntimeEnv;
    private readonly engine: SyncEngine;
    /** 连接 id -> 引擎里的连接对象，用于收到 message / close 时定位。 */
    private readonly connections = new Map<string, SyncConnection>();
    private readonly adminToken?: string;
    /**
     * 是否把本 DO 的所有连接都当作「本机受信」。
     *
     * 仅供本地开发：DO 内部无法区分公网来源（请求的 hostname 可被伪造），
     * 所以生产环境必须靠 `VULTRO_ADMIN_TOKEN`。这里要求显式设置
     * `VULTRO_TRUST_LOCALHOST=true` 才放开（dev 由 vite 插件自动注入），避免误判成「反正 localhost 安全」。
     */
    private readonly trustLocalhost: boolean;

    constructor(state: DurableObjectStateLike, env: RuntimeEnv) {
      this.state = state;
      this.env = env;
      this.adminToken =
        typeof env.VULTRO_ADMIN_TOKEN === "string" && env.VULTRO_ADMIN_TOKEN
          ? env.VULTRO_ADMIN_TOKEN
          : undefined;
      // dev 模式由 vite 插件注入 "true"；生产构建不含该变量。
      this.trustLocalhost = env.VULTRO_TRUST_LOCALHOST === "true";

      const namespace = env.VULTRO_DO as DurableObjectNamespaceLike | undefined;
      this.engine = new SyncEngine({
        // 事务器就是 VultroDO 的 DO stub；请求格式与 `/internal/*` 一致。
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
        // DO 的 alarm 是单次调度；引擎每次需要 Ping 时重新设置。
        schedulePing: (runAt) => {
          const setAlarm = this.state.storage.setAlarm;
          if (!setAlarm) return;
          void setAlarm.call(this.state.storage, runAt).catch(() => {
            // 某些测试环境没有 alarm 支持，忽略即可。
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

    /** DO 的 alarm：定期给客户端发送 Ping，避免连接因 60 秒无消息被断开。 */
    async alarm(): Promise<void> {
      this.engine.ping();
    }

    private acceptWebSocket(request: Request): Response {
      const pair = new (globalThis as any).WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      server.accept();

      const connection = this.engine.attach(server, {
        // DO 收到的请求是 Worker 转发来的，`request.url` 的 hostname 来自
        // 客户端可伪造的 Host 头，**不能**用它判断「是否本机」。
        //
        // 因此默认不受信（必须配 VULTRO_ADMIN_TOKEN）。本地开发如果不想配
        // token，可以显式设置 VULTRO_TRUST_LOCALHOST=true——这是一个明确
        // 的部署选择，而不是靠请求内容猜测。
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
      options.prefix,
    ),
  };
}

/**
 * 给 deploymentUrl 加上路由前缀（幂等）。
 *
 * 已经带前缀时原样返回，避免重复配置时拼成 `/v/v`。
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
