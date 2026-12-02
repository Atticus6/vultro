/**
 * ============================================================================
 * @vultro/bun
 * ============================================================================
 *
 * `@vultro/core` 的 Bun 运行时适配层。
 *
 * 与 `@vultro/cf` 的差异只在「平台外壳」，内核完全一致：
 *
 * | 能力       | Cloudflare              | Bun                        |
 * | ---------- | ----------------------- | -------------------------- |
 * | HTTP       | Worker `fetch`          | `Bun.serve`                |
 * | 存储       | DO SQLite / D1          | `Bun.SQL` + SQLite 文件    |
 * | 事务串行化 | 单 DO 实例              | 进程内 Mutex（单进程）     |
 * | WebSocket  | `WebSocketPair`         | `server.upgrade`           |
 * | 定时任务   | DO `alarm`              | `setTimeout`               |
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
  createHttpApi,
  createRuntimeGraph,
  D1CachedDocumentStore,
  isLocalHost,
  syncSocketDataToString,
  type BlobStore,
  type D1DatabaseLike,
  type DocumentStore,
  type HttpApi,
  type Runtime,
  type SyncConnection,
} from "@vultro/core";
import { createBunSqlDatabase, type BunSqlLike } from "./sql.ts";
import { createLocalBlobStore } from "./blob-store.ts";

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
   * import { createS3BlobStore } from "@vultro/bun";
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

/** 运行时组合结果。 */
export interface BunRuntime {
  /** 底层 Runtime，测试 / 高级用法可直接访问。 */
  runtime: Runtime;
  /** Convex HTTP API（`(request) => Promise<Response>`）。 */
  http: HttpApi;
  /** 同步引擎；`Bun.serve` 的 websocket handler 直接驱动它。 */
  sync: SyncEngine;
  /**
   * 是否允许本机连接免 token 访问系统接口。
   *
   * 由 `createBunRuntime` 的 `trustLocalhost` 决定（默认 true）。
   * `createBunHandler` 会读取它，应用不需要再传一次。
   */
  trustLocalhost: boolean;
  /**
   * 处理一次 HTTP 请求。
   *
   * `context.local` 表示请求是否来自本机（受信），由调用方基于
   * `server.requestIP()` 等真实来源给出；省略时按不受信处理。
   */
  handle(request: Request, context?: { local?: boolean }): Promise<Response>;
  /** 等待异步后端（SQLite 写入）落盘。 */
  flush(): Promise<void>;
  /** 关闭底层数据库连接。 */
  close(): Promise<void>;
  /**
   * 规范化后的路由前缀（`""` 表示不加前缀）。
   *
   * `createBunHandler` 会读取它，应用只需要在 `createBunRuntime` 配一次。
   */
  prefix: string;
}

/**
 * 创建一个 Bun 运行时。
 *
 * 装配顺序与 Cloudflare 版保持一致：先建异步文档存储，再建 Runtime 图，
 * 最后把 HTTP 与同步引擎接上。这样两个运行时的启动语义相同。
 */
export async function createBunRuntime(options: BunRuntimeOptions): Promise<BunRuntime> {
  const resolved = resolveDataDir(options);
  // 规范化前缀，并把 deploymentUrl 也带上它——这样 `ctx.storage.getUrl()`
  // 返回的地址天然会经过 handler，应用不需要手动拼接。
  const prefix = normalizePrefix(options.prefix ?? "");
  const deploymentUrl = withPrefix(options.deploymentUrl, prefix);
  const sql = resolveSql(resolved.database);
  const database = createBunSqlDatabase(sql);

  // 文档存储走 D1 那条「同步接口 + 异步持久化」的路径。
  // 这与 CF 的 d1 直连模式完全相同，只是底层换成了本地 SQLite 文件。
  let store: D1CachedDocumentStore | undefined;
  const runtime = createRuntimeGraph({
    // `sql` 在异步后端下不会被 DocumentStore 使用，但 Runtime 的若干
    // 内部服务（execution logs / usage limits / project）仍然需要它。
    // 这里传入一个惰性抛错的占位执行器，避免误用到同步路径。
    sql: createUnavailableSql(),
    schema: options.schema,
    modules: options.modules,
    components: options.components as never,
    storeFactory: (schema) => {
      store = new D1CachedDocumentStore(schema, database);
      return store as unknown as DocumentStore;
    },
    backend: "d1",
    d1: database,
    deploymentUrl,
    // deploymentUrl 为空时，存储 URL 用相对前缀 `/v1/_storage/...`。
    prefix: prefix || undefined,
    // 字节后端：默认 `local`，目录在数据目录下的 `blobs/`。
    blobs: resolveBlobs(options, resolved.dir),
  });

  // D1 后端的所有内存缓存都要从数据库恢复一次。
  await runtime.loadBackends();

  const http = createHttpApi(runtime, { adminToken: options.adminToken });

  const sync = new SyncEngine({
    // Bun 是单进程：同步引擎直接调用同一个 http API，不需要经过网络。
    transactor: { fetch: (request: Request) => http(request) },
    adminToken: options.adminToken,
    // Bun 没有 DO alarm，用 setTimeout 调度 Ping。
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
  // SyncDO，Bun 版没有独立的 DO，必须在同一进程里把提交版本转给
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
      if (store) await store.flush();
      await runtime.flushExecutionLogs();
    },
    async close(): Promise<void> {
      await store?.flush();
      await sql.close();
    },
  };
}

/**
 * 把前缀规范成 `/xxx` 形式。
 *
 * 接受 `"v"` / `"/v"` / `"/v/"` 三种写法，统一成 `/v`；空串原样返回。
 */
function normalizePrefix(prefix: string): string {
  const trimmed = prefix.trim().replace(/^\/+|\/+$/g, "");
  return trimmed ? `/${trimmed}` : "";
}

/**
 * 给 deploymentUrl 加上前缀（幂等）。
 *
 * 已经带前缀时原样返回，避免应用重复配置时拼成 `/v/v`。
 */
function withPrefix(
  deploymentUrl: string | undefined,
  prefix: string,
): string | undefined {
  if (!deploymentUrl || !prefix) return deploymentUrl;
  const base = deploymentUrl.replace(/\/+$/, "");
  if (base === prefix || base.endsWith(prefix)) return base;
  return `${base}${prefix}`;
}

/**
 * 解析 `blobs` 选项。
 *
 * 默认走本地磁盘：Bun 自带文件系统，把字节写到磁盘比塞进 SQLite 更合理
 * （数据库只留元数据，体积不会随文件增长）。
 *
 * `BlobStore` 实例（如 `createS3BlobStore(...)`）原样返回，runtime 不关心
 * 具体是哪种后端；`"none"` 则关闭外部字节后端。
 */
function resolveBlobs(
  options: BunRuntimeOptions,
  dataDir: string | undefined,
): BlobStore | undefined {
  const mode = options.blobs;
  // `"none"` 显式关闭外部字节后端：字节只存 SQLite 的 base64 副本。
  if (mode === "none") return undefined;
  // 已经是 BlobStore 实例（`createS3BlobStore` / `createLocalBlobStore`）。
  if (mode) return mode;

  // 默认：本地磁盘，目录在数据目录下的 `blobs/`。
  const defaultRoot = dataDir ? `${dataDir}/blobs` : `${process.cwd()}/.vultro/blobs`;
  return createLocalBlobStore({ root: options.blobDir ?? defaultRoot });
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

/**
 * 同步 SQL 执行器的占位实现。
 *
 * 异步后端（D1 / Bun.SQL）下，文档读写全部走 `storeFactory`，同步 SQL
 * 只会被「误用」时触达。这里显式抛错，避免静默走错路径。
 */
function createUnavailableSql() {
  return {
    exec(): never {
      throw new Error(
        "Synchronous SQL is not available in the Bun runtime; use the async document store",
      );
    },
  };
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
