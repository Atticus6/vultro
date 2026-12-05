import {
  SyncEngine,
  createHttpApi,
  createRuntimeGraph,
  type BlobStore,
  type D1DatabaseLike,
  type HttpApi,
  type Runtime,
  type SchemaInfo,
  type StorageFactory,
} from "./index.ts";
import type {
  DocStoreBackend,
  DocStoreRuntime,
  MysqlClientLike,
  PostgresClientLike,
} from "./docstore.ts";
import type { SchedulerDriver, SchedulerDriverFactory } from "./scheduler-driver.ts";

/**
 * ============================================================================
 * SQLite 系运行时的公共组合
 * ============================================================================
 *
 * Bun 与 Node 适配层的差异只在「SQL 驱动」和「HTTP 外壳」：
 * - Bun 用 `Bun.SQL` + `Bun.serve`；
 * - Node 用 `node:sqlite` + `node:http`。
 *
 * 事务、查询引擎、HTTP API、同步引擎、文件存储这些装配逻辑完全相同。
 * 把它们放在 core 的子路径里（不从 `@vultro/core` 主入口导出），可以让
 * 两个适配层共享同一份实现，同时避免 Cloudflare Worker 构建把这段
 * 「本地 SQLite」代码带进产物。
 *
 * 这个模块不 import 任何 `Bun.*` / `node:*`：数据库由调用方传入
 * `D1DatabaseLike`，字节后端由调用方传入 `BlobStore`，关闭数据库通过
 * `closeDatabase` 回调完成。因此它仍然是平台无关的。
 */

/** `createSqliteRuntime` 的选项。 */
export interface SqliteRuntimeOptions {
  /** 已经适配成 core `D1DatabaseLike` 的异步 SQL 驱动。 */
  database: D1DatabaseLike;
  /** 用户 schema（`defineSchema()` 的返回值）。 */
  schema?: unknown;
  /** 函数模块映射：`{ messages: import * as messages }`。 */
  modules: Record<string, unknown>;
  /** 挂载的 Convex components。 */
  components?: Record<string, unknown>;
  /** deployment 的公开地址，用于 `ctx.storage.getUrl()` 返回绝对 URL。 */
  deploymentUrl?: string;
  /** API 路由前缀，例如 `"/v"`；空串表示不加前缀。 */
  prefix?: string;
  /**
   * 文件存储工厂；由运行时包提供默认值（原生 SQLite + 本地文件夹）。
   *
   * 传了 `storage` 后 `blobs` 会被忽略；保留它是为了测试 / 嵌入式调用。
   */
  storage?: StorageFactory;
  /**
   * 文档存储后端选择器（`pgStore()` / `mysqlStore()` 等）。
   *
   * 未提供时沿用默认的 D1 适配路径（原生 SQLite 文件）。
   */
  docStore?: DocStoreBackend;
  /** Postgres client；外部 docstore 的后端 `create()` 需要。 */
  postgres?: PostgresClientLike;
  /** MySQL client；外部 docstore 的后端 `create()` 需要。 */
  mysql?: MysqlClientLike;
  /** 当前运行时；传给后端包的 `create(runtime, context)`。 */
  runtime?: DocStoreRuntime;
  /** 文件字节后端；仅在未传 `storage` 时使用。 */
  blobs?: BlobStore;
  /** 系统 UDF 的 admin token。 */
  adminToken?: string;
  /** 是否允许本机连接免 token 访问系统接口，默认 true。 */
  trustLocalhost?: boolean;
  /** 关闭底层数据库连接；由适配层提供（`Bun.SQL` / `node:sqlite`）。 */
  closeDatabase?: () => Promise<void>;
  /**
   * 平台定时任务驱动器；由运行时包提供。
   *
   * - Bun / Node：`createTimeoutSchedulerDriver`（`setTimeout`）；
   * - Cloudflare / Cloud：DO alarm 驱动；
   * - 省略：只同步 cron / 写入 scheduled job，不自动到点执行（测试 /
   *   嵌入式场景可以手动调用 `runDueScheduledJobs()`）。
   */
  scheduler?: SchedulerDriverFactory;
}

/** 运行时组合结果。 */
export interface SqliteRuntime {
  /** 底层 Runtime，测试 / 高级用法可直接访问。 */
  runtime: Runtime;
  /** Convex HTTP API（`(request) => Promise<Response>`）。 */
  http: HttpApi;
  /** 同步引擎；WebSocket handler 直接驱动它。 */
  sync: SyncEngine;
  /** 是否允许本机连接免 token 访问系统接口。 */
  trustLocalhost: boolean;
  /** 处理一次 HTTP 请求。 */
  handle(request: Request, context?: { local?: boolean }): Promise<Response>;
  /** 等待异步后端（SQLite 写入）落盘。 */
  flush(): Promise<void>;
  /** 关闭底层数据库连接。 */
  close(): Promise<void>;
  /** 规范化后的路由前缀（`""` 表示不加前缀）。 */
  prefix: string;
}

/**
 * 创建一个基于异步 SQLite 的本地运行时。
 *
 * 装配顺序与 Cloudflare 版保持一致：先建异步文档存储，再建 Runtime 图，
 * 最后把 HTTP 与同步引擎接上。这样三个运行时的启动语义相同。
 */
export async function createSqliteRuntime(
  options: SqliteRuntimeOptions,
): Promise<SqliteRuntime> {
  // 规范化前缀，并把 deploymentUrl 也带上它——这样 `ctx.storage.getUrl()`
  // 返回的地址天然会经过 handler，应用不需要手动拼接。
  const prefix = normalizePrefix(options.prefix ?? "");
  const deploymentUrl = withPrefix(options.deploymentUrl, prefix);

  if (!options.docStore) {
    throw new Error(
      "createSqliteRuntime requires a docStore backend (e.g. sqliteStore() from @vultro/docstore-sqlite)",
    );
  }
  // 驱动器在 Runtime 构造完成后才能创建（它要回调 runDue），但构造期间
  // 的 onSchedule 也需要一个稳定的转发目标，因此先用闭包捕获变量。
  let schedulerDriver: SchedulerDriver | undefined;
  const runtime = createRuntimeGraph({
    // `sql` 在异步后端下不会被 DocumentStore 使用，但 Runtime 的若干
    // 内部服务（execution logs / usage limits / project）仍然需要它。
    // 这里传入一个惰性抛错的占位执行器，避免误用到同步路径。
    sql: createUnavailableSql(),
    schema: options.schema,
    modules: options.modules,
    components: options.components as never,
    docStore: options.docStore,
    ...(options.postgres ? { postgres: { client: options.postgres } } : {}),
    ...(options.mysql ? { mysql: { client: options.mysql } } : {}),
    runtime: options.runtime,
    backend: "d1",
    d1: options.database,
    deploymentUrl,
    // deploymentUrl 为空时，存储 URL 用相对前缀 `/v1/_storage/...`。
    prefix: prefix || undefined,
    storage: options.storage,
    blobs: options.blobs,
    // scheduled job / cron 有新时间时交给平台驱动器；没有驱动器时保持
    // 旧行为（只落库，不自动唤醒）。
    onSchedule: (runAt) => {
      void schedulerDriver?.schedule(runAt);
    },
  });

  // D1 后端的所有内存缓存都要从数据库恢复一次。
  await runtime.loadBackends();

  if (options.scheduler) {
    schedulerDriver = options.scheduler({
      nextRun: () => runtime.nextScheduledRun(),
      runDue: () => runtime.runDueScheduledJobs(),
    });
    await schedulerDriver.start();
  }

  const http = createHttpApi(runtime, { adminToken: options.adminToken });

  const sync = new SyncEngine({
    // 单进程：同步引擎直接调用同一个 http API，不需要经过网络。
    transactor: { fetch: (request: Request) => http(request) },
    adminToken: options.adminToken,
    // 本地运行时没有 DO alarm，用 setTimeout 调度 Ping。
    schedulePing: (runAt) => {
      const delay = Math.max(0, runAt - Date.now());
      const timer = setTimeout(() => {
        sync.ping();
      }, delay);
      // 不阻止进程退出。
      (timer as unknown as { unref?: () => void }).unref?.();
    },
  });

  // 提交后广播给所有订阅者。
  //
  // 这是实时订阅的关键一环：Cloudflare 版由 VultroDO 的 `onCommit` 通知
  // SyncDO，本地版没有独立的 DO，必须在同一进程里把提交版本转给
  // `SyncEngine`，否则 WebSocket 订阅永远收不到 mutation 之后的更新。
  runtime.setCommitListener?.((version: number) => {
    void sync.notify(version);
  });

  return {
    runtime,
    http,
    sync,
    prefix,
    trustLocalhost: options.trustLocalhost !== false,
    async handle(request: Request, context: { local?: boolean } = {}): Promise<Response> {
      const response = await http(request, { local: context.local });
      // query 不触发 flushBackends；返回前把执行日志落盘，
      // 保证进程重启后 Project Usage / usage limits 不归零。
      await runtime.flushExecutionLogs();
      return response;
    },
    async flush(): Promise<void> {
      await runtime.flushBackends();
      await runtime.flushExecutionLogs();
    },
    async close(): Promise<void> {
      // 先停掉驱动器，避免关闭数据库后还有定时器触发。
      await schedulerDriver?.dispose?.();
      schedulerDriver = undefined;
      await runtime.flushBackends();
      await options.closeDatabase?.();
    },
  };
}

/**
 * 把前缀规范成 `/xxx` 形式。
 *
 * 接受 `"v"` / `"/v"` / `"/v/"` 三种写法，统一成 `/v`；空串原样返回。
 */
export function normalizePrefix(prefix: string): string {
  const trimmed = prefix.trim().replace(/^\/+|\/+$/g, "");
  return trimmed ? `/${trimmed}` : "";
}

/**
 * 给 deploymentUrl 加上前缀（幂等）。
 *
 * 已经带前缀时原样返回，避免应用重复配置时拼成 `/v/v`。
 */
export function withPrefix(
  deploymentUrl: string | undefined,
  prefix: string,
): string | undefined {
  if (!deploymentUrl || !prefix) return deploymentUrl;
  const base = deploymentUrl.replace(/\/+$/, "");
  if (base === prefix || base.endsWith(prefix)) return base;
  return `${base}${prefix}`;
}

/**
 * 同步 SQL 执行器的占位实现。
 *
 * 异步后端（D1 / Bun.SQL / node:sqlite）下，文档读写全部走 `storeFactory`，
 * 同步 SQL 只会被「误用」时触达。这里显式抛错，避免静默走错路径。
 */
function createUnavailableSql() {
  return {
    exec(): never {
      throw new Error(
        "Synchronous SQL is not available in this runtime; use the async document store",
      );
    },
  };
}
