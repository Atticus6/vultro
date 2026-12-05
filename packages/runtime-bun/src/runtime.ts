/**
 * ============================================================================
 * @vultro/runtime-bun
 * ============================================================================
 *
 * `@vultro/core` 的 Bun 运行时适配层。
 *
 * 与 `@vultro/runtime-cf` 的差异只在「平台外壳」，内核完全一致：
 *
 * | 能力       | Cloudflare              | Bun                        |
 * | ---------- | ----------------------- | -------------------------- |
 * | HTTP       | Worker `fetch`          | `Bun.serve`                |
 * | 存储       | DO SQLite / D1          | `Bun.SQL` + SQLite 文件    |
 * | 事务串行化 | 单 DO 实例              | 进程内 Mutex（单进程）     |
 * | WebSocket  | `WebSocketPair`         | `server.upgrade`           |
 * | 定时任务   | DO `alarm`              | `setTimeout`（SchedulerDriver） |
 * | 同步引擎   | `SyncEngine`（core）    | 同一个 `SyncEngine`        |
 *
 * 因为同步协议、事务、查询引擎都在 core 里，这里只做三件事：
 * 1. 把 `Bun.SQL` 适配成 core 的异步存储后端；
 * 2. 把 HTTP 请求交给 core 的 `createHttpApi`；
 * 3. 把 WebSocket 连接交给 core 的 `SyncEngine`。
 *
 * 单进程天然等价于「一个 shard」，所以不需要 CF 那套 shard / 区域路由。
 */

import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  SyncEngine,
  isLocalHost,
  syncSocketDataToString,
  type BlobStore,
  type D1DatabaseLike,
  type DocStoreBackend,
  type PostgresClientLike,
  type MysqlClientLike,
  type SyncConnection,
} from "@vultro/core";
import type { StorageFactory } from "@vultro/core/storage";
import { sqliteStore } from "@vultro/docstore-sqlite";
import "@vultro/docstore-sqlite/runtime";
import { createSqliteRuntime, type SqliteRuntime } from "@vultro/core/sqlite-runtime";
import { createBunSqlDatabase, type BunSqlLike } from "./sql.ts";
import { createTimeoutSchedulerDriver } from "./scheduler.ts";
import { createBunStorage } from "./storage.ts";
import { installBunWasmFetch } from "./wasm-fetch.ts";

/** 一个 Bun WebSocket 连接需要的最小能力。 */
export interface BunSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

/** `createBunRuntime` 的选项。 */
export interface BunRuntimeOptions {
  /** 用户 schema（`defineSchema()` 的返回值）。 */
  schema?: unknown;
  /** 函数模块映射：`{ messages: import * as messages }`。 */
  modules: Record<string, unknown>;
  /** 挂载的 Convex components。 */
  components?: Record<string, unknown>;
  /**
   * 数据目录。**推荐用法**：整个应用的数据（SQLite、文件字节）都放这里，
   * 备份一个目录就等于备份全部数据。
   *
   * 目录布局（使用默认的本地磁盘后端时）：
   *
   * ```text
   * <dataDir>/
   *   data.sqlite                    # 文档、元数据、执行日志
   *   blobs/
   *     objects/<storageId>          # 文件字节
   *     objects/<storageId>.meta.json
   * ```
   *
   * 目录不存在会自动创建。与 `database` 二选一，不能同时传。
   */
  dataDir?: string;
  /**
   * SQLite 数据库。
   *
   * 传 `Bun.SQL` 实例，或直接传文件路径（内部会用 `Bun.SQL` 打开）。
   *
   * 传**目录**（推荐）时会自动在其下创建 `data.sqlite`；传文件路径则只
   * 影响数据库本身，文件字节的默认目录退化为 `<文件所在目录>/blobs`。
   * 与 `dataDir` 二选一。
   */
  database?: BunSqlLike | string;
  /**
   * 使用 Postgres（Neon）作为文档存储。
   *
   * 与 `database` 二选一；提供后不再创建本地 SQLite。`pg` / `postgres`
   * 的 client 都满足 `PostgresClientLike`，由调用方负责连接生命周期。
   */
  postgres?: PostgresClientLike;
  /**
   * 使用 MySQL / TiDB 作为文档存储。
   *
   * 与 `database` / `postgres` 三选一；提供后不再创建本地 SQLite。
   * `mysql2/promise` 的 connection 满足 `MysqlClientLike`，由调用方负责
   * 连接生命周期。
   */
  mysql?: MysqlClientLike;
  /**
   * 自定义文件存储工厂；省略时使用 Bun 默认值（原生 SQLite + 本地文件夹）。
   *
   * 生成的入口会从 `vultro.config.ts` 的 `storage: s3Storage()` 等选择器
   * 注入；嵌入式调用也可以直接传工厂。
   */
  storage?: StorageFactory;
  /** 文档存储后端包选择器；省略时使用本地 SQLite 适配路径。 */
  docStore?: DocStoreBackend;
  /** deployment 的公开地址，用于 `ctx.storage.getUrl()` 返回绝对 URL。 */
  deploymentUrl?: string;
  /**
   * API 路由前缀，例如 `"/v"`。空串表示不加前缀。
   *
   * 配了之后 runtime 会自动处理两件事，应用**不需要**再手动拼：
   *
   * 1. `ctx.storage.getUrl()` / `generateUploadUrl()` 返回的地址带上前缀；
   * 2. `createBunHandler` 从传入路径里剥掉前缀再交给内核。
   *
   * 内核看到的仍是 `/api/...` 原始路径，所以 `convex/` 下的代码不用改。
   */
  prefix?: string;
  /**
   * 文件字节存哪里。**默认使用本地磁盘**（内部调用
   * `createLocalBlobStore`，目录是 `<dataDir>/blobs`），开箱就有真正的
   * 文件存储，不必先配对象存储。
   *
   * 只接受两种值：
   *
   * - 不传（默认）：`createLocalBlobStore({ root: <dataDir>/blobs })`；
   * - `"none"`：字节只存 SQLite 的 base64 副本（与 Cloudflare 无 R2 时一致），
   *   适合「文件很小、想少一个目录」的场景；
   * - `BlobStore` 实例：任意后端。用 `createS3BlobStore({...})` 接 S3 /
   *   MinIO，或用 `createLocalBlobStore({ root })` 换目录。
   *
   * 元数据始终留在 SQLite，所以切换后端不影响已登记的文件列表；
   * 但**旧文件不会自动迁移**，换后端后旧文件的字节读不到（会回退到
   * SQLite 副本，如果之前没开双写则返回 404）。
   *
   * ```ts
   * import { createS3BlobStore } from "@vultro/runtime-bun";
   *
   * // 默认：本地磁盘，SQLite 与文件字节都在 dataDir 下
   * await createBunRuntime({ modules, dataDir: ".vultro" });
   *
   * // S3（AWS 或 MinIO）：显式构造适配器
   * await createBunRuntime({
   *   modules,
   *   dataDir: ".vultro",
   *   blobs: createS3BlobStore({
   *     bucket: "my-bucket",
   *     region: "us-east-1",
   *     accessKeyId: process.env.S3_KEY!,
   *     secretAccessKey: process.env.S3_SECRET!,
   *   }),
   * });
   *
   * // 本地磁盘换目录
   * await createBunRuntime({
   *   modules,
   *   dataDir: ".vultro",
   *   blobs: createLocalBlobStore({ root: "/data/blobs" }),
   * });
   * ```
   */
  blobs?: "none" | BlobStore;
  /**
   * 默认本地磁盘后端的根目录。默认 `<dataDir>/blobs`。
   *
   * 已由 `blobs: createLocalBlobStore({ root })` 取代；保留是为了向后兼容。
   */
  blobDir?: string;
  /**
   * 系统 UDF 的 admin token。
   *
   * 未设置时**不会**按 localhost 自动放行：请求 hostname 来自可伪造的
   * Host 头，用它判断来源是安全漏洞。本机开发靠 `handle()` 的
   * `context.local`（`createBunHandler` 已用 `server.requestIP()` 判定）。
   */
  adminToken?: string;
  /**
   * 是否允许「本机连接」免 token 访问系统接口。默认 `true`。
   *
   * 默认放开是因为直连场景下 `server.requestIP()` 给出的就是真实远端
   * 地址，公网客户端不会被判成本机。
   *
   * **反向代理场景**：nginx / Caddy 等同机代理转发后，socket 地址一律是
   * `127.0.0.1`，公网请求会被误判为本机。为此 `isLocalPeer()` 只要看到
   * 转发头（`x-forwarded-for` / `x-real-ip` / `forwarded`）就直接拒绝本机
   * 判定，不再依赖 socket 地址。
   *
   * 如果代理不写转发头、或者部署方希望**彻底**关掉本机免 token，把它设为
   * `false`——此时系统接口只能靠 `adminToken` 访问。
   */
  trustLocalhost?: boolean;
}

/**
 * 运行时组合结果。
 *
 * 与 Node 共享 `SqliteRuntime` 结构（见 `@vultro/core/sqlite-runtime`）；
 * 差异只在创建时使用的 SQL 驱动。
 */
export type BunRuntime = SqliteRuntime;

/**
 * 创建一个 Bun 运行时。
 *
 * 平台无关的装配（文档存储 / HTTP API / 同步引擎）在
 * `@vultro/core/sqlite-runtime`；这里只负责把 `Bun.SQL` 和本地磁盘
 * BlobStore 解析成 core 需要的接口。
 */
export async function createBunRuntime(options: BunRuntimeOptions): Promise<BunRuntime> {
  // 兼容 `password-hash-wasm` 等直接 import `.wasm` 的包（Convex Auth 依赖）。
  installBunWasmFetch();
  const documentBackends = [options.database, options.postgres, options.mysql].filter(
    (value) => value !== undefined,
  );
  if (documentBackends.length > 1) {
    throw new Error("database / postgres / mysql 只能选一个");
  }

  const resolved = resolveDataDir(options);
  // Storage 工厂只描述「字节放哪里」；SQL / D1 / 前缀 / deploymentUrl 都由
  // Runtime 通过 StorageContext 注入，避免两边各算一次。
  const docStore = options.docStore ?? sqliteStore();
  const storage =
    options.storage ??
    createBunStorage({
      dataDir: resolved.dir,
      ...(options.blobDir ? { blobDir: options.blobDir } : {}),
      ...(options.blobs ? { blobs: options.blobs } : {}),
    });

  if (options.mysql) {
    const database = docStore.createDatabase?.("bun", { mysql: options.mysql });
    if (!database) {
      throw new Error(
        "mysql requires `docStore: mysqlStore()` from @vultro/docstore-mysql",
      );
    }
    return createSqliteRuntime({
      database,
      schema: options.schema,
      modules: options.modules,
      components: options.components,
      deploymentUrl: options.deploymentUrl,
      prefix: options.prefix,
      storage,
      docStore,
      mysql: options.mysql,
      scheduler: createTimeoutSchedulerDriver,
      runtime: "bun",
      adminToken: options.adminToken,
      trustLocalhost: options.trustLocalhost,
      // MySQL client 由调用方管理，运行时不负责关闭。
    });
  }

  if (options.postgres) {
    const database = docStore.createDatabase?.("bun", {
      postgres: options.postgres,
    });
    if (!database) {
      throw new Error(
        "postgres requires `docStore: pgStore()` from @vultro/docstore-postgres",
      );
    }
    return createSqliteRuntime({
      database,
      schema: options.schema,
      modules: options.modules,
      components: options.components,
      deploymentUrl: options.deploymentUrl,
      prefix: options.prefix,
      storage,
      docStore,
      postgres: options.postgres,
      scheduler: createTimeoutSchedulerDriver,
      runtime: "bun",
      adminToken: options.adminToken,
      trustLocalhost: options.trustLocalhost,
      // pg client 由调用方管理，运行时不负责关闭。
    });
  }

  const sql = resolveSql(resolved.database);
  return createSqliteRuntime({
    database: createBunSqlDatabase(sql),
    schema: options.schema,
    modules: options.modules,
    components: options.components,
    deploymentUrl: options.deploymentUrl,
    prefix: options.prefix,
    storage,
    docStore: docStore,
    scheduler: createTimeoutSchedulerDriver,
    runtime: "bun",
    adminToken: options.adminToken,
    trustLocalhost: options.trustLocalhost,
    closeDatabase: () => sql.close(),
  });
}

/**
 * 把 `dataDir` / `database` 归一成「数据目录 + 数据库文件」。
 *
 * 支持的输入：
 *
 * - `dataDir: ".vultro"` → 目录 `.vultro`，数据库 `.vultro/data.sqlite`；
 * - `database: ".vultro"`（目录，不存在）→ 同上；
 * - `database: ".vultro/data.sqlite"`（文件）→ 目录 `.vultro`；
 * - `database: ":memory:"` → 内存库，没有目录；
 * - 都不传 → 默认 `.vultro/data.sqlite`（相对 cwd）。
 *
 * 判断「目录还是文件」不能只看后缀：用户可能用 `.sqlite3` / `.db3` 甚至
 * 没有后缀的数据库文件名。这里的规则是——**已存在的路径一律当文件**，
 * 只有不存在且没有数据库后缀的路径才按目录处理。
 */
function resolveDataDir(options: BunRuntimeOptions): {
  database: BunSqlLike | string;
  dir: string | undefined;
} {
  if (options.dataDir) {
    // 显式 dataDir 优先；此时 database 只能是内存实例（文件路径会和 dataDir 冲突）。
    if (typeof options.database === "string") {
      throw new Error("传 dataDir 时不要再传 database 文件路径，两者只能选一个");
    }
    return {
      database: options.database ?? join(options.dataDir, "data.sqlite"),
      dir: options.dataDir,
    };
  }

  const database = options.database;
  // 都没传：给一个默认数据目录，避免把 undefined 当成 SQL 实例传下去
  // （那样会在 `close()` / 初始化时抛 "undefined is not an object"）。
  if (database === undefined) {
    const dir = join(process.cwd(), ".vultro");
    return { database: join(dir, "data.sqlite"), dir };
  }
  // 内存实例 / 显式传入的 SQL 客户端：没有目录概念。
  if (typeof database !== "string") {
    return { database, dir: undefined };
  }

  const path = database.startsWith("file://") ? database.slice(7) : database;
  // `:memory:` 是 SQLite 的特殊标记，必须原样传给驱动。
  // 当成目录会拼出 `:memory:/data.sqlite`，把内存库变成磁盘库。
  if (path === ":memory:") {
    return { database, dir: undefined };
  }

  // 已存在的路径一律当文件——即使后缀不是 `.sqlite` / `.db`。
  // 否则 `existing.sqlite3` 会被当成目录，`mkdirSync` 直接 EEXIST。
  if (existsSync(path) && statSync(path).isFile()) {
    return { database, dir: dirname(resolve(path)) };
  }
  // 有数据库后缀 → 文件（可能尚未创建）。
  if (/\.(sqlite3?|db3?)$/i.test(path)) {
    return { database, dir: dirname(resolve(path)) };
  }
  // 其余视为目录：数据库文件名固定为 `data.sqlite`。
  return { database: join(path, "data.sqlite"), dir: path };
}

/** 把 `Bun.SQL` 实例或文件路径统一成实例。 */
function resolveSql(database: BunSqlLike | string): BunSqlLike {
  if (typeof database !== "string") return database;
  // Bun.SQL 的 sqlite 适配器：`sqlite://` 前缀 + 绝对路径。
  const path = database.startsWith("file://") ? database.slice(7) : database;
  // `:memory:` 是 SQLite 的特殊标记，不落盘、也不需要建目录。
  if (path === ":memory:") {
    const BunSql = (
      globalThis as { Bun?: { SQL?: new (options: unknown) => BunSqlLike } }
    ).Bun?.SQL;
    if (!BunSql) {
      throw new Error("Bun.SQL is not available in this runtime");
    }
    return new BunSql({ url: "sqlite://:memory:", adapter: "sqlite" });
  }
  // 目录不存在时 SQLite 会报 SQLITE_CANTOPEN。数据目录（如 `.vultro/`）
  // 通常是运行时才创建的，这里主动建好，避免用户第一次启动就失败。
  const dir = dirname(resolve(path));
  if (dir) mkdirSync(dir, { recursive: true });
  const url = `sqlite://${path}`;
  const BunSql = (globalThis as { Bun?: { SQL?: new (options: unknown) => BunSqlLike } })
    .Bun?.SQL;
  if (!BunSql) {
    throw new Error("Bun.SQL is not available in this runtime");
  }
  return new BunSql({ url, adapter: "sqlite" });
}

/** 把 Bun 的 WebSocket 连接接到同步引擎上。 */
export function attachBunSocket(
  sync: SyncEngine,
  ws: BunSocketLike,
  options: { local?: boolean } = {},
): SyncConnection {
  const connection = sync.attach(ws, options);
  return connection;
}

// `isLocalHost` 只判断字符串形式的本机 hostname，适合显示 / 日志。
// 判断连接是否受信请用 `handler.ts` 的 `isLocalPeer`（基于真实远端地址）。
export { syncSocketDataToString, isLocalHost };
export type { D1DatabaseLike };
