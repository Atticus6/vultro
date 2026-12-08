/**
 * ============================================================================
 * @vultro/runtime-bun
 * ============================================================================
 *
 * Bun runtime adapter layer for `@vultro/core`: `Bun.serve` + `Bun.SQL` (SQLite file).
 *
 * Typical usage (the library provides the handler, the app starts `Bun.serve` itself):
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
 *   // Frontend page: Bun's built-in bundler compiles the TSX / CSS referenced by the HTML on demand.
 *   routes: { "/": index },
 *   // server must be passed: WebSocket upgrades need server.upgrade().
 *   fetch(req, server) {
 *     return handler.fetch(req, server);
 *   },
 *   websocket: handler.websocket,
 * });
 * ```
 *
 * Why the library provides a handler but no server: route composition (how the frontend is
 * mounted, whether extra routes are needed) is an application-level decision, and
 * `Bun.HTMLBundle` can only be used as a `routes` value, never inside a `Response`.
 * `Bun.serve` must therefore be called by the application.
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
// Default scheduled job driver: in-process setTimeout (reused by the Node runtime).
export { createTimeoutSchedulerDriver } from "./scheduler.ts";
// Default Storage: native SQLite metadata + local folder bytes.
export { createBunStorage, type BunStorageOptions } from "./storage.ts";
// Local disk byte backend (implementation moved to `@vultro/storage-local`).
export {
  createLocalBlobStore,
  localBlobPath,
  type LocalBlobStoreOptions,
} from "@vultro/storage-local";
// Interface types for implementing custom backends.
export type {
  BlobStore,
  BlobStoreObject,
  BlobStorePutOptions,
  StorageFactory,
} from "@vultro/core/storage";

// Note: `isLocalHost(hostname)` is based on a forgeable Host header and is only suitable
// for display / logging; use `isLocalPeer(server, request)` to decide whether a connection
// is trusted.
export { isLocalHost, syncSocketDataToString } from "@vultro/core";

// Load component registrations from the manifest (for Bun entries that bypass Vite).
export {
  componentsManifestPath,
  loadComponentsFromManifest,
  type ComponentManifestEntry,
} from "./components.ts";
