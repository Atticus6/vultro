import { defineConfig } from "@vultro/core/config";
import { ROUTE_PREFIX } from "@vultro/play-shared/src/route-prefix";

/**
 * ============================================================================
 * play · Bun 运行时
 * ============================================================================
 *
 * 业务函数和 React UI 在 `packages/play-shared`；这个 app 只声明 Bun
 * 运行时配置。`vultro dev` 会启动 Vite 前端 + 一个真正的 Bun 子进程
 * （`Bun.serve` + `Bun.SQL`），Vite 把 `/v1/*` 转发给它。
 */
export default defineConfig({
  convexDir: "../../packages/play-shared/convex",
  runtime: "bun",
  prefix: ROUTE_PREFIX,
  bun: {
    port: 3000,
    hostname: "0.0.0.0",
    dataDir: ".vultro",
  },
});
