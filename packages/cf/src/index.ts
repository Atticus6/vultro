/**
 * ============================================================================
 * @vultro/cf
 * ============================================================================
 *
 * `@vultro/core` 的 Cloudflare 适配层。
 *
 * core 本身是平台无关的（运行时 / 事务 / 查询引擎 / HTTP API / 同步协议），
 * 本包只负责把 core 装配到 Cloudflare Workers + Durable Objects 上：
 *
 * - `createRuntime` / `defineConcave`：组合 DO、RPC entrypoint 与 Worker；
 * - `createRuntimeWorker`：Worker 路由（HTTP API + WebSocket 转发）；
 * - RPC entrypoint 工厂：UDF 执行、数据服务、同步传输；
 * - 同步拓扑与协调器：多 shard / 区域亲和。
 *
 * 这样 core 不 import 任何 `cloudflare:*` 模块，Bun 运行时（`@vultro/bun`）
 * 可以复用同一套内核。
 */

// 组合入口：返回 VultroDO / VultroSyncDO / Worker
export { createRuntime } from "./durable-objects.ts";
export {
  defineConcave,
  type ConcaveComposition,
  type ConcaveRequiredBinding,
  type ConcaveWranglerFragment,
  type DefineConcaveOptions,
} from "./define.ts";

// RPC entrypoint 工厂
export {
  createConcaveDataServiceRpc,
  createSyncTransportRpc,
  createUdfExecutorRpc,
  PlainRpcEntrypoint,
  type RpcBindingNames,
  type RpcEntrypointOptions,
} from "./rpc.ts";

// Worker 入口（测试 / 自定义路由可单独使用）
export { createRuntimeWorker } from "./worker.ts";

// isolated UDF 执行（UDF 运行在独立 Worker，通过 RPC 访问数据服务）
export {
  createIsolatedUdfExecutor,
  RemoteDocumentStore,
  type IsolatedDataServiceLike,
  type IsolatedUdfExecutorOptions,
} from "./isolated.ts";

// 同步协调器（global-auto 拓扑）
export {
  createSyncCoordinatorDO,
  type SyncCoordinatorOptions,
} from "./sync-coordinator.ts";

// Cloudflare 平台的最小结构类型
export type {
  DurableObjectGetOptions,
  DurableObjectNamespaceLike,
  DurableObjectStateLike,
  DurableObjectStorageLike,
  DurableObjectStubLike,
  RuntimeEnv,
} from "./platform.ts";
