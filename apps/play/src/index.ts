import { defineConcave } from "@vultro/core";
// @ts-ignore Cloudflare 运行时模块在部署时由 Workers 提供
import { WorkerEntrypoint } from "cloudflare:workers";
import { components } from "../convex/_generated/components";
import schema from "../convex/schema";
import * as crons from "../convex/crons";
import * as demo from "../convex/demo";
import * as documents from "../convex/documents";
import * as e2e from "../convex/e2e";
import * as http from "../convex/http";
import * as messages from "../convex/messages";
import * as todos from "../convex/todos";

/**
 * ============================================================================
 * play Worker 入口
 * ============================================================================
 *
 * 这里是唯一的 Cloudflare 组合点：
 * - `defineConcave` 把 schema、函数模块、DO 与 RPC entrypoints 组合起来；
 * - 导出的 `ConcaveDO` / `VultroDO` 负责事务与存储；
 * - 导出的 `SyncDO` / `VultroSyncDO` 负责 WebSocket 订阅与广播；
 * - `UdfExecutorRpc` / `ConcaveDataService` / `SyncTransportRpc` 是 RPC 入口；
 * - 默认导出的 `worker` 负责 HTTP 路由。
 *
 * cloudflare.config.ts 中的 durable_objects 绑定必须与这里的导出名一致。
 */
const concave = defineConcave({
  schema,
  modules: {
    messages,
    e2e,
    todos,
    demo,
    documents,
    crons,
    http,
  },
  components,
  docstore: "d1",
  workerEntrypointBase: WorkerEntrypoint,
});

export const ConcaveDO = concave.ConcaveDO;
export const SyncDO = concave.SyncDO;
export const UdfExecutorRpc = concave.UdfExecutorRpc;
export const ConcaveDataService = concave.ConcaveDataService;
export const SyncTransportRpc = concave.SyncTransportRpc;

// 兼容现有 cloudflare.config.ts 的 DO 导出名。
export const VultroDO = concave.ConcaveDO;
export const VultroSyncDO = concave.SyncDO;
export default concave.worker;
