/**
 * ============================================================================
 * @vultro/runtime-cf
 * ============================================================================
 *
 * Cloudflare adapter layer for `@vultro/core`.
 *
 * core itself is platform agnostic (runtime / transactions / query engine / HTTP API
 * / sync protocol); this package only wires core onto Cloudflare Workers + Durable
 * Objects:
 *
 * - `createRuntime` / `defineWorker`: compose DOs, RPC entrypoints and the Worker;
 * - `createRuntimeWorker`: Worker routing (HTTP API + WebSocket forwarding);
 * - RPC entrypoint factories: UDF execution, data service, sync transport;
 * - sync topology and coordinator: multiple shards / region affinity.
 *
 * This keeps core free of any `cloudflare:*` import so the Bun runtime
 * (`@vultro/runtime-bun`) can reuse the exact same kernel.
 */

// Composition entry point: returns VultroDO / VultroSyncDO / Worker.
export { createRuntime } from "./durable-objects.ts";
// Default storage: DO SQLite / D1 metadata plus R2 bytes.
export { createCloudflareStorage, type CloudflareStorageOptions } from "./storage.ts";
// Scheduled task driver: DO alarm.
export { createAlarmSchedulerDriver, type AlarmSchedulerOptions } from "./scheduler.ts";
export {
  defineWorker,
  type WorkerComposition,
  type RequiredBinding,
  type WranglerFragment,
  type DefineWorkerOptions,
} from "./define.ts";

// RPC entrypoint factories.
export {
  createDataServiceRpc,
  createSyncTransportRpc,
  createUdfExecutorRpc,
  PlainRpcEntrypoint,
  type RpcBindingNames,
  type RpcEntrypointOptions,
} from "./rpc.ts";

// Worker entry point (can be used standalone for tests / custom routing).
export { createRuntimeWorker } from "./worker.ts";

// Isolated UDF execution (UDFs run in a separate Worker and reach the data service over RPC).
export {
  createIsolatedUdfExecutor,
  RemoteDocumentStore,
  type IsolatedDataServiceLike,
  type IsolatedUdfExecutorOptions,
} from "./isolated.ts";

// Sync coordinator (global-auto topology).
export {
  createSyncCoordinatorDO,
  type SyncCoordinatorOptions,
} from "./sync-coordinator.ts";

// Minimal structural types for the Cloudflare platform.
export type {
  DurableObjectGetOptions,
  DurableObjectNamespaceLike,
  DurableObjectStateLike,
  DurableObjectStorageLike,
  DurableObjectStubLike,
  RuntimeEnv,
} from "./platform.ts";
