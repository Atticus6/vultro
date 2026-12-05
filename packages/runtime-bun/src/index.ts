/**
 * ============================================================================
 * @vultro/runtime-bun
 * ============================================================================
 *
 * `@vultro/core` 的 Bun 运行时适配层：`Bun.serve` + `Bun.SQL`（SQLite 文件）。
 *
 * 典型用法（handler 由库提供，`Bun.serve` 由应用自己启动）：
 *
 * ```ts
 * import { createBunRuntime, createBunHandler } from "@vultro/runtime-bun";
 * import index from "./index.html";
 *
 * const runtime = await createBunRuntime({
 *   schema,
 *   modules: { messages },
 *   dataDir: ".vultro",
 * });
 *
 * const handler = createBunHandler(runtime);
 *
 * Bun.serve({
 *   port: 3000,
 *   // 前端页面：Bun 内置打包器会按需编译 HTML 引用的 TSX / CSS。
 *   routes: { "/": index },
 *   // 必须传 server：WebSocket 升级要用 server.upgrade()。
 *   fetch(req, server) {
 *     return handler.fetch(req, server);
 *   },
 *   websocket: handler.websocket,
 * });
 * ```
 *
 * 为什么库只给 handler 不给 server：路由编排（前端怎么挂、要不要额外路由）
 * 属于应用层决定；`Bun.HTMLBundle` 也只能作为 `routes` 的值使用，无法塞进
 * `Response`，所以 `Bun.serve` 必须在应用侧调用。
 */

export {
  createBunRuntime,
  attachBunSocket,
  type BunRuntime,
  type BunRuntimeOptions,
  type BunSocketLike,
} from "./runtime.ts";
export {
  createBunHandler,
  isLocalPeer,
  type BunHandler,
  type BunHandlerOptions,
  type BunSocketData,
} from "./handler.ts";
export { createBunSqlDatabase, type BunSqlLike } from "./sql.ts";
// 默认定时任务驱动器：进程内 setTimeout（Node 运行时复用）。
export { createTimeoutSchedulerDriver } from "./scheduler.ts";
// 默认 Storage：原生 SQLite 元数据 + 本地文件夹字节。
export { createBunStorage, type BunStorageOptions } from "./storage.ts";
// 本地磁盘字节后端（实现已移到 `@vultro/storage-local`）。
export {
  createLocalBlobStore,
  localBlobPath,
  type LocalBlobStoreOptions,
} from "@vultro/storage-local";
// 便于实现自定义后端时拿到接口类型。
export type {
  BlobStore,
  BlobStoreObject,
  BlobStorePutOptions,
  StorageFactory,
} from "@vultro/core/storage";

// 注意：`isLocalHost(hostname)` 基于可伪造的 Host 头，只适合显示 / 日志；
// 判断连接是否受信请用 `isLocalPeer(server, request)`。
export { isLocalHost, syncSocketDataToString } from "@vultro/core";

// 从 manifest 加载组件注册（不经过 Vite 的 Bun 入口使用）。
export {
  componentsManifestPath,
  loadComponentsFromManifest,
  type ComponentManifestEntry,
} from "./components.ts";
