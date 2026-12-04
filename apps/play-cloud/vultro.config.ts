import { defineConfig } from "@vultro/core/config";
import { ROUTE_PREFIX } from "@vultro/play-shared/src/route-prefix";

/**
 * ============================================================================
 * play · Cloud（workerd）运行时
 * ============================================================================
 *
 * 业务函数和 React UI 在 `packages/play-shared`；这个 app 使用基于
 * `cloudflare/workerd` 二次精简的 `@vultro/runtime-cloud`：
 * - dev：`vultro dev` 由 `@vultro/vite-plugin` 打包 worker 并拉起本地 `workerd`；
 * - build：`vite build` 产出 `dist/client` 与标准 Cloudflare Worker `dist/server/index.js`（含 `.wasm`）。
 */
export default defineConfig({
  convexDir: "../../packages/play-shared/convex",
  runtime: "cloud",
  prefix: ROUTE_PREFIX,
  cloud: {
    port: 8790,
    hostname: "127.0.0.1",
    dataDir: ".vultro",
    r2: true,
  },
});
