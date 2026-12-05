/**
 * ============================================================================
 * @vultro/runtime-node
 * ============================================================================
 *
 * `@vultro/core` 的 Node 适配层：
 *
 * - `createNodeRuntime()`：`node:sqlite` + 与 Bun 相同的内核组合；
 * - `createNodeServer()`：`node:http` + `ws`，提供 Convex HTTP API、同步
 *   WebSocket 与 `dist/client` 静态托管。
 *
 * 与 `@vultro/runtime-cf` / `@vultro/runtime-bun` 共享同一份 core，业务函数不需要任何改动。
 */
export {
  createNodeRuntime,
  type NodeRuntime,
  type NodeRuntimeOptions,
} from "./runtime.ts";
export { createNodeServer, type NodeServer, type NodeServerOptions } from "./server.ts";
export { createNodeSql, type NodeSql } from "./sql.ts";
// 默认定时任务驱动器：与 Bun 共用的进程内 setTimeout 实现。
export { createTimeoutSchedulerDriver } from "@vultro/runtime-bun/scheduler";
// 默认 Storage：原生 SQLite 元数据 + 本地文件夹字节。
export { createNodeStorage, type NodeStorageOptions } from "./storage.ts";
