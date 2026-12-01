import { createRuntime } from "@vultro/core";
import schema from "../convex/schema";
import * as e2e from "../convex/e2e";
import * as messages from "../convex/messages";
import * as todos from "../convex/todos";

/**
 * ============================================================================
 * play Worker 入口
 * ============================================================================
 *
 * 这里是唯一的 Cloudflare 组合点：
 * - `createRuntime` 把 schema 与 convex/ 下的函数模块交给核心运行时；
 * - 导出的 `VultroDO` 负责事务与存储；
 * - 导出的 `VultroSyncDO` 负责 WebSocket 订阅与广播；
 * - 默认导出的 `worker` 负责 HTTP 路由。
 *
 * cloudflare.config.ts 中的 durable_objects 绑定必须与这里的导出名一致。
 */
const runtime = createRuntime({
  schema,
  modules: {
    messages,
    e2e,
    todos,
  },
});

export const VultroDO = runtime.VultroDO;
export const VultroSyncDO = runtime.VultroSyncDO;
export default runtime.worker;
