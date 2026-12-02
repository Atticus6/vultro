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

import { mkdirSync } from "node:fs";
import {
  SyncEngine,
  createHttpApi,
  createRuntimeGraph,
  D1CachedDocumentStore,
  isLocalHost,
  syncSocketDataToString,
  type D1DatabaseLike,
  type DocumentStore,
  type HttpApi,
  type Runtime,
  type SyncConnection,
} from "@vultro/core";
import { createBunSqlDatabase, type BunSqlLike } from "./sql.ts";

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
   * SQLite 数据库。
   *
   * 传 `Bun.SQL` 实例，或直接传文件路径（内部会用 `Bun.SQL` 打开）。
   * 生产入口通常传 `.vultro/data.sqlite`。
   */
  database: BunSqlLike | string;
  /** deployment 的公开地址，用于 `ctx.storage.getUrl()` 返回绝对 URL。 */
  deploymentUrl?: string;
  /** 系统 UDF 的 admin token；未配置时仅 localhost 受信。 */
  adminToken?: string;
}

/** 运行时组合结果。 */
export interface BunRuntime {
  /** 底层 Runtime，测试 / 高级用法可直接访问。 */
  runtime: Runtime;
  /** Convex HTTP API（`(request) => Promise<Response>`）。 */
  http: HttpApi;
  /** 同步引擎；`Bun.serve` 的 websocket handler 直接驱动它。 */
  sync: SyncEngine;
  /** 处理一次 HTTP 请求。 */
  handle(request: Request): Promise<Response>;
  /** 等待异步后端（SQLite 写入）落盘。 */
  flush(): Promise<void>;
  /** 关闭底层数据库连接。 */
  close(): Promise<void>;
}

/**
 * 创建一个 Bun 运行时。
 *
 * 装配顺序与 Cloudflare 版保持一致：先建异步文档存储，再建 Runtime 图，
 * 最后把 HTTP 与同步引擎接上。这样两个运行时的启动语义相同。
 */
export async function createBunRuntime(options: BunRuntimeOptions): Promise<BunRuntime> {
  const sql = resolveSql(options.database);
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
    deploymentUrl: options.deploymentUrl,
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
    async handle(request: Request): Promise<Response> {
      const response = await http(request);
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

/** 把 `Bun.SQL` 实例或文件路径统一成实例。 */
function resolveSql(database: BunSqlLike | string): BunSqlLike {
  if (typeof database !== "string") return database;
  // Bun.SQL 的 sqlite 适配器：`sqlite://` 前缀 + 绝对路径。
  const path = database.startsWith("file://") ? database.slice(7) : database;
  // 目录不存在时 SQLite 会报 SQLITE_CANTOPEN。数据目录（如 `.vultro/`）
  // 通常是运行时才创建的，这里主动建好，避免用户第一次启动就失败。
  const dir = path.slice(0, path.lastIndexOf("/"));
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

export { syncSocketDataToString, isLocalHost };
export type { D1DatabaseLike };
