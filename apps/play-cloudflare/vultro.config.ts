import { defineConfig } from "@vultro/core/config";
import { ROUTE_PREFIX } from "@vultro/play-shared/src/route-prefix";

/**
 * ============================================================================
 * play · Cloudflare 运行时
 * ============================================================================
 *
 * 业务函数和 React UI 都在 `packages/play-shared`；这个 app 只负责
 * Cloudflare 的部署结构（Worker 名、DO / R2 / 同步绑定）。
 *
 * `convexDir` 指向共享包里的 `convex/`。Vite 插件会把它解析成绝对路径，
 * 生成虚拟入口时直接 import 共享模块；codegen 也会在共享包目录里运行。
 */
export default defineConfig({
  convexDir: "../../packages/play-shared/convex",
  runtime: "cloudflare",
  prefix: ROUTE_PREFIX,
  cloudflare: {
    // 显式声明文档存储类型：本示例用 DO SQLite，不需要 pg / mysql2 驱动。
    // 只有把 docstore 改成 "postgres" / "mysql" 时才需要安装对应驱动。
    docstore: "sqlite",
    // 可选：Cloudflare account id。写进生成的 wrangler `account_id`；
    // 不填时 `wrangler deploy` 会读取 CLOUDFLARE_ACCOUNT_ID 环境变量。
    accountId: "your-account-id",
    worker: {
      name: "play",
      compatibilityDate: "2026-11-23",
      // 浏览器端是 React SPA；API / WebSocket 路径由 `@vultro/vite-plugin`
      // 自动加入 `run_worker_first`，应用不需要手写。
      assets: {
        html_handling: "auto-trailing-slash",
        not_found_handling: "single-page-application",
      },
      placement: { mode: "smart" },
    },
    // 不配置 d1：文档和 deployment 快照默认都在 Durable Object SQLite。
    // 文件内容写入 R2；本地 `vite dev` 会自动启动 R2 模拟器。
    r2: { name: "vultro-play-storage" },
    sync: { shards: 4, regions: "enam,weur,apac,eeur" },
  },
});
