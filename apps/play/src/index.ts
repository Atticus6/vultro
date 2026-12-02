import { createRuntime } from "@vultro/cf";
// 前后端共用的 API 前缀；页面资源不跟随它（见 `route-prefix.ts`）。
import { ROUTE_PREFIX } from "./route-prefix";
import { components } from "../convex/_generated/components";
import schema from "../convex/schema";
import * as crons from "../convex/crons";
import * as demo from "../convex/demo";
import * as documents from "../convex/documents";
import * as e2e from "../convex/e2e";
import * as files from "../convex/files";
import * as http from "../convex/http";
import * as messages from "../convex/messages";
import * as todos from "../convex/todos";

/**
 * ============================================================================
 * play Worker 入口
 * ============================================================================
 *
 * 结构与 `apps/play-bun` 保持一致：**先创建 runtime，再创建 handler**。
 *
 * - `createRuntime` 只负责「内核 + 平台能力」：schema、函数模块、D1 文档
 *   存储、Durable Object 类；
 * - 之后导出的 `VultroDO` / `VultroSyncDO` 是 Cloudflare 要求的 DO 类；
 * - 默认导出的 `worker` 是 HTTP / WebSocket 的路由 handler。
 *
 * 这样两个运行时的入口形状一致（Bun 侧是 `createBunRuntime` +
 * `createBunHandler`），读代码时不需要在两种组合风格之间切换。
 *
 * 注意：这里用 `createRuntime` 而不是 `defineWorker`。`defineWorker` 会
 * 额外创建 RPC entrypoint（`UdfExecutorRpc` / `DataService` /
 * `SyncTransportRpc`）并生成 wrangler 片段，但 `cloudflare.config.ts` 并没有
 * 声明这些 export——play 是单 Worker + 两个 DO 的部署，用不到 RPC。
 * 需要 isolated 执行或自定义绑定时再换回 `defineWorker` 即可。
 *
 * `cloudflare.config.ts` 中的 `exports` 必须与这里的导出名一致。
 */
const runtime = createRuntime({
  schema,
  modules: {
    messages,
    e2e,
    files,
    todos,
    demo,
    documents,
    crons,
    http,
  },
  components,
  docstore: "d1",
  // API 路由前缀：只在 Worker 的 handler 层剥离，内核看到的仍是
  // `/api/...` 原始路径。改这里就能给整个 deployment 换个挂载点，
  // 不需要动 `convex/` 下的任何代码。
  //
  // `deploymentUrl` 由 runtime 自动加前缀，应用不需要手动拼。
  prefix: ROUTE_PREFIX,
});

export const VultroDO = runtime.VultroDO;
export const VultroSyncDO = runtime.VultroSyncDO;

/** Worker 的 HTTP / WebSocket 路由。 */
export default runtime.worker;
