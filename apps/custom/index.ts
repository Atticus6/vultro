/**
 * ============================================================================
 * custom 入口
 * ============================================================================
 *
 * 复用 `@vultro/play-shared` 的 `convex/` 业务代码和 React 前端，但不用
 * Vite 插件，而是直接组合 `@vultro/runtime-bun` 的 `createBunRuntime` +
 * `createBunHandler`。
 *
 * 与 `plays/play-bun` 的区别：
 * - `plays/play-bun`：Vite 前端 + Bun 子进程（由 Vite 插件编排）；
 * - `apps/custom`：Bun 内置 HTML 打包器 + `Bun.serve`，展示完全自定义的
 *   服务器编排方式。
 *
 * 路由编排放在这里而不是库里：`@vultro/runtime-bun` 只提供 handler（API + WebSocket），
 * 前端页面怎么挂由应用决定。这里用 Bun 内置的 HTML 打包器
 * （`import index from "./index.html"`）——它会按需编译 TSX / CSS 并注入
 * 开发期热更新脚本，因此不需要先跑一次 Vite 构建。
 *
 * `index.html` 引用本应用的 `src/client.tsx`，后者再复用共享包的前端。
 */

import {
  createBunHandler,
  createBunRuntime,
  componentsManifestPath,
  loadComponentsFromManifest,
  type BlobStore,
} from "@vultro/runtime-bun";
// 前后端共用的 API 前缀；页面资源不跟随它（见 `route-prefix.ts`）。
import { createS3BlobStore } from "@vultro/storage-s3";
import { ROUTE_PREFIX } from "@vultro/play-shared/src/route-prefix";
import index from "./index.html";
import schema from "../../packages/play-shared/convex/schema";
import * as crons from "../../packages/play-shared/convex/crons";
import * as demo from "../../packages/play-shared/convex/demo";
import * as documents from "../../packages/play-shared/convex/documents";
import * as e2e from "../../packages/play-shared/convex/e2e";
import * as files from "../../packages/play-shared/convex/files";
import * as http from "../../packages/play-shared/convex/http";
import * as messages from "../../packages/play-shared/convex/messages";
import * as todos from "../../packages/play-shared/convex/todos";

/**
 * 数据目录。
 *
 * 应用的所有持久化数据都在这里，备份一个目录就等于备份全部：
 *
 * ```text
 * .vultro/
 *   data.sqlite               # 文档、文件元数据、执行日志
 *   blobs/objects/<id>        # 文件字节（默认本地磁盘后端）
 * ```
 *
 * 默认放在本应用下的 `.vultro/`，可通过 `VULTRO_DATA_DIR` 覆盖。
 * 整个目录已加入 `.gitignore`。
 */
const components = await loadComponentsFromManifest(
  `${import.meta.dir}/../../packages/play-shared/convex`,
);
const dataDir = process.env.VULTRO_DATA_DIR ?? `${import.meta.dir}/.vultro`;

const port = Number(process.env.PORT ?? 3000);
const hostname = process.env.HOST ?? "0.0.0.0";

// Convex Auth 组件读取 CONVEX_CLOUD_URL 校验 token issuer；
// 自定义入口不经过 Vite 插件，这里按与 Runtime 相同的优先级初始化：
// VULTRO_DEPLOYMENT_URL > 本机地址，再拼接 API 前缀。
const prefixPath = ROUTE_PREFIX.replace(/^\/+|\/+$/g, "");
const cloudBase = process.env.VULTRO_DEPLOYMENT_URL ?? `http://localhost:${port}`;
process.env.CONVEX_CLOUD_URL ??= `${cloudBase.replace(/\/+$/, "")}${prefixPath ? `/${prefixPath}` : ""}`;

/**
 * 文件字节后端选择。
 *
 * 不设 `VULTRO_BLOBSTORE`（或设成 `local`）时用**默认的本地磁盘后端**：
 * `createBunRuntime` 内部会调用 `createLocalBlobStore`，目录是
 * `<dataDir>/blobs/`，与数据库同目录，备份数据目录即可一起备份。
 *
 * 设 `VULTRO_BLOBSTORE=s3` 时改用 S3（AWS 或 MinIO 等兼容实现），
 * 需要同时提供下面这些环境变量：
 *
 * - `VULTRO_S3_BUCKET`（必填）
 * - `VULTRO_S3_REGION`（默认 us-east-1）
 * - `VULTRO_S3_ACCESS_KEY_ID` / `VULTRO_S3_SECRET_ACCESS_KEY`（必填）
 * - `VULTRO_S3_ENDPOINT`（MinIO 必填，AWS 可省略）
 * - `VULTRO_S3_PREFIX`（可选，同一 bucket 放多个 deployment）
 *
 * 选 `none` 时字节只存 SQLite 的 base64 副本，与 Cloudflare 无 R2 时一致。
 *
 * 返回值直接交给 `createBunRuntime({ blobs })`：`undefined` 表示用默认的
 * 本地磁盘，其余情况是已经构造好的 `BlobStore` 实例。
 */
function resolveBlobs(): "none" | BlobStore | undefined {
  const mode = process.env.VULTRO_BLOBSTORE ?? "local";
  if (mode === "none") return "none";
  if (mode === "s3") {
    const bucket = process.env.VULTRO_S3_BUCKET;
    const accessKeyId = process.env.VULTRO_S3_ACCESS_KEY_ID;
    const secretAccessKey = process.env.VULTRO_S3_SECRET_ACCESS_KEY;
    if (!bucket || !accessKeyId || !secretAccessKey) {
      throw new Error(
        "VULTRO_BLOBSTORE=s3 需要 VULTRO_S3_BUCKET / VULTRO_S3_ACCESS_KEY_ID / VULTRO_S3_SECRET_ACCESS_KEY",
      );
    }
    return createS3BlobStore({
      bucket,
      accessKeyId,
      secretAccessKey,
      region: process.env.VULTRO_S3_REGION ?? "us-east-1",
      ...(process.env.VULTRO_S3_ENDPOINT
        ? { endpoint: process.env.VULTRO_S3_ENDPOINT }
        : {}),
      ...(process.env.VULTRO_S3_PREFIX ? { prefix: process.env.VULTRO_S3_PREFIX } : {}),
    });
  }
  // `local`（默认）：交给 runtime 用默认的 createLocalBlobStore。
  return undefined;
}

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
  // 只指定目录：SQLite 与文件字节都会落在 dataDir 下。
  dataDir,
  // runtime 会自动把 `prefix` 拼进 deploymentUrl，这里不需要手动加。
  deploymentUrl: process.env.VULTRO_DEPLOYMENT_URL ?? `http://localhost:${port}`,
  prefix: ROUTE_PREFIX,
  adminToken: process.env.VULTRO_ADMIN_TOKEN,
  blobs: resolveBlobs(),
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
  //
  // 首页**不跟随 API 前缀**：前缀只用于后端接口，页面资源仍在根路径。
  // 前端通过 `window.location.origin + 前缀` 作为 Convex 客户端地址
  // （见 `@vultro/play-shared/src/client`），所以不需要给 HTML 也加前缀。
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

console.log(`[vultro] custom listening on http://${hostname}:${server.port}`);
console.log(`[vultro] data dir: ${dataDir}`);
if (ROUTE_PREFIX) console.log(`[vultro] route prefix: ${ROUTE_PREFIX}`);

/** 优雅退出：先落盘再关闭数据库，避免丢失最近的写入。 */
async function shutdown(): Promise<void> {
  server.stop(true);
  await runtime.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
