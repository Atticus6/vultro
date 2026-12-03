import { defineConfig } from "@vultro/core/config";
import { ROUTE_PREFIX } from "@vultro/play-shared/src/route-prefix";

/**
 * ============================================================================
 * play · Node 运行时
 * ============================================================================
 *
 * 业务函数和 React UI 在 `packages/play-shared`；这个 app 只声明 Node
 * 运行时配置。`vultro dev` 会启动 Vite 前端 + 一个真正的 Node 子进程
 * （`node:http` + `node:sqlite` + `ws`），Vite 把 `/v1/*` 转发给它。
 */
export default defineConfig({
  convexDir: "../../packages/play-shared/convex",
  runtime: "node",
  prefix: ROUTE_PREFIX,
  node: {
    port: 3000,
    hostname: "0.0.0.0",
    dataDir: ".vultro",
  },
});
