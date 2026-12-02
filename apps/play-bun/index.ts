/**
 * ============================================================================
 * play-bun 入口
 * ============================================================================
 *
 * 与 `apps/play` 跑**同一份** `convex/` 业务代码和 React 前端，区别只在平台外壳：
 *
 * - `apps/play`：Cloudflare Workers + Durable Objects（`@vultro/cf`）；
 * - `apps/play-bun`：Bun + `Bun.serve` + `Bun.SQL`（`@vultro/bun`）。
 *
 * 路由编排放在这里而不是库里：`@vultro/bun` 只提供 handler（API + WebSocket），
 * 前端页面怎么挂由应用决定。这里用 Bun 内置的 HTML 打包器
 * （`import index from "./index.html"`）——它会按需编译 TSX / CSS 并注入
 * 开发期热更新脚本，因此不需要先跑一次 Vite 构建。
 *
 * `index.html` 用相对路径引用 `../play/src/client.tsx`，复用同一份 React 源码。
 */

import { createBunHandler, createBunRuntime } from "@vultro/bun";
import index from "./index.html";
import { components } from "../play/convex/_generated/components";
import schema from "../play/convex/schema";
import * as crons from "../play/convex/crons";
import * as demo from "../play/convex/demo";
import * as documents from "../play/convex/documents";
import * as e2e from "../play/convex/e2e";
import * as files from "../play/convex/files";
import * as http from "../play/convex/http";
import * as messages from "../play/convex/messages";
import * as todos from "../play/convex/todos";

/**
 * 数据目录。
 *
 * 默认放在本应用下的 `.vultro/`，可通过 `VULTRO_DATA_DIR` 覆盖。
 * SQLite 文件名为 `data.sqlite`；整个目录已加入 `.gitignore`。
 */
const dataDir = process.env.VULTRO_DATA_DIR ?? `${import.meta.dir}/.vultro`;
const database = `${dataDir}/data.sqlite`;

const port = Number(process.env.PORT ?? 3000);
const hostname = process.env.HOST ?? "0.0.0.0";

const runtime = await createBunRuntime({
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
  database,
  deploymentUrl: process.env.VULTRO_DEPLOYMENT_URL ?? `http://localhost:${port}`,
  adminToken: process.env.VULTRO_ADMIN_TOKEN,
  // 本机免 token 默认开启（开发方便）；部署在同机反向代理后面时，
  // socket 地址会全是 127.0.0.1，此时要么设 VULTRO_TRUST_LOCALHOST=false，
  // 要么配 VULTRO_ADMIN_TOKEN。设成 false 后系统接口只认 token。
  trustLocalhost: process.env.VULTRO_TRUST_LOCALHOST !== "false",
});

const handler = createBunHandler(runtime);

const server = Bun.serve({
  port,
  hostname,
  // 只把首页注册成 HTML 路由；其余路径（`/api/*`、`/health`、`/_storage/*` …）
  // 都落到下面的 fetch，由 handler 判断。
  routes: {
    "/": index,
  },
  // 必须把 server 句柄传给 handler：WebSocket 升级要用 `server.upgrade()`，
  // 少了这个参数同步连接会直接 500。
  fetch(req, server) {
    return handler.fetch(req, server);
  },
  websocket: handler.websocket,
});

console.log(`[vultro] play-bun listening on http://${hostname}:${server.port}`);
console.log(`[vultro] sqlite: ${database}`);

/** 优雅退出：先落盘再关闭数据库，避免丢失最近的写入。 */
async function shutdown(): Promise<void> {
  server.stop(true);
  await runtime.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
