import { defineConfig } from "@vultro/core/config";
import { ROUTE_PREFIX } from "@vultro/play-shared/src/route-prefix";

/**
 * ============================================================================
 * play · Cloudflare 运行时（frameworkEntry 组合模式）
 * ============================================================================
 *
 * 业务函数和 React UI 都在 `packages/play-shared`；这个 app 演示
 * `cloudflare.frameworkEntry`：框架生成的 Worker 主入口把 `prefix` 下的
 * 请求交给 Vultro 运行时，其余请求转发给 `src/index.ts` 的 default export
 * （自定义 API）。
 *
 * **frameworkEntry 必须同时配置顶层 `prefix`**：框架用它划分 Vultro API
 * 与自定义入口的路由边界，缺省时 `resolveVultroConfig` 直接报错。
 *
 * `convexDir` 指向共享包里的 `convex/`。Vite 插件会把它解析成绝对路径，
 * 生成虚拟入口时直接 import 共享模块；codegen 也会在共享包目录里运行。
 */
export default defineConfig({
  convexDir: "../../packages/play-shared/convex",
  runtime: "cloudflare",
  prefix: ROUTE_PREFIX,
  cloudflare: {
    // 自定义入口：prefix 外的请求（TanStack Start 的 SSR 页面与路由）
    // 都由它处理。TanStack Start 自动检测 src/server.ts 作为它的
    // 自定义 server entry，因此一个文件同时服务两个框架。
    //
    // 注意 assets 配置：frameworkEntry 模式下插件会强制
    // `not_found_handling: "none"`（未命中静态文件的请求落到 Worker，
    // 由自定义入口按 prefix 拆分路由），这里的 SPA 回退会被覆盖。
    frameworkEntry: "src/server.ts",
    // 显式声明文档存储类型：本示例用 DO SQLite，不需要 pg / mysql2 驱动。
    // 只有把 docstore 改成 "postgres" / "mysql" 时才需要安装对应驱动。
    docstore: "sqlite",
    // 不写 accountId：留空时 `wrangler deploy` 读取 CLOUDFLARE_ACCOUNT_ID，
    // 避免把占位值写进生成配置（显式 account_id 优先于环境变量，会让部署
    // 指向不存在的账号）。需要固定账号时再填真实值。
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
