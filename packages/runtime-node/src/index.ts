/**
 * ============================================================================
 * @vultro/runtime-node
 * ============================================================================
 *
 * Node adapter layer for `@vultro/core`:
 *
 * - `createNodeRuntime()`: `node:sqlite` plus the same kernel composition as Bun;
 * - `createNodeServer()`: `node:http` + `ws`, providing the Convex HTTP API, sync
 *   WebSocket and `dist/client` static hosting.
 *
 * It shares the same core with `@vultro/runtime-cf` / `@vultro/runtime-bun`, so business
 * functions need no changes.
 */
export {
  createNodeRuntime,
  type NodeRuntime,
  type NodeRuntimeOptions,
} from "./runtime.ts";
export { createNodeServer, type NodeServer, type NodeServerOptions } from "./server.ts";
export { createNodeSql, type NodeSql } from "./sql.ts";
// Default scheduled job driver: the in-process setTimeout implementation shared with Bun.
export { createTimeoutSchedulerDriver } from "@vultro/runtime-bun/scheduler";
// Default Storage: native SQLite metadata + local folder bytes.
export { createNodeStorage, type NodeStorageOptions } from "./storage.ts";
