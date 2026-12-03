import { defineConfig } from "@vultro/core/config";
import { ROUTE_PREFIX } from "./src/route-prefix.ts";

// `vultro.config.ts` 只描述**静态部署结构**，并且刻意只依赖
// `@vultro/core/config` 这个运行时无关的入口：
// - `defineConfig` 是恒等函数，仅用于给下面的对象提供类型提示；
// - 它不 import `@vultro/cf` / `@vultro/bun` / `@vultro/node`，
//   因此加载配置不会把任何运行时适配层的依赖带进来。
//
// 运行时选择、默认值、wrangler 配置生成都不在这里做：`@vultro/vite-plugin`
// 读取这个对象后交给 `@vultro/core/config` 的 `resolveVultroConfig()` 归一化。
// 同一份配置可以被 Cloudflare / Bun / Node 任意一种运行时使用。
//
// 环境变量也不在这里读取：它们由平台在运行时注入（`.dev.vars`、
// `wrangler secret put`、wrangler `vars` 或宿主进程环境）。

/**
 * ============================================================================
 * play 应用的 Vultro 配置
 * ============================================================================
 *
 * 1. **运行时选择**：`runtime: "cloudflare"` 使用 Durable Objects + Worker；
 *    切换成 `"bun"` 时读取 `bun` 段，忽略 `cloudflare` 绑定。
 * 2. **入口选项**：`entry` 省略时，`@vultro/vite-plugin` 会在 Vite 编译期
 *    注入虚拟入口 `virtual:vultro/entry`，用户不需要手写 `src/index.ts`。
 * 3. **wrangler 注入**：Cloudflare 分支自动声明 VultroDO / VultroSyncDO、
 *    D1 / R2 / 同步绑定，由插件在构建时注入给 Cloudflare 插件。
 *
 * API 路由前缀从 `src/route-prefix.ts` 读取，前后端共用同一个常量。
 */
export default defineConfig({
  // `convex/` 相对项目根目录；Vite 插件也会读取这份配置定位 codegen 根目录。
  convexDir: "convex",
  // 这个应用部署在 Cloudflare；本地想用 Bun 运行时调试时可改成 "bun"。
  runtime: "cloudflare",
  // 后端接口挂在 `/v1` 下，页面资源仍在根路径；两种运行时通用。
  prefix: ROUTE_PREFIX,
  cloudflare: {
    // 可选：Cloudflare account id。写进生成的 wrangler `account_id`；
    // 不填时 `wrangler deploy` 会读取 CLOUDFLARE_ACCOUNT_ID 环境变量。
    accountId: "your-account-id",
    // 默认把文档存在 Durable Object 自己的 SQLite 里；
    // D1 仍然用于 deployment 快照 / 历史写穿，需要文档直连 D1 时再显式
    // 配置 `docstore: "d1"`。
    worker: {
      name: "play",
      compatibilityDate: "2026-11-23",
      // 浏览器端是 React SPA；API / WebSocket 路径由 `@vultro/vite-plugin`
      // 自动加入 `run_worker_first`（见插件内部路由表），应用不需要手写。
      assets: {
        html_handling: "auto-trailing-slash",
        not_found_handling: "single-page-application",
      },
      // Worker 使用 Cloudflare Smart Placement；SyncDO 的区域亲和由
      // `sync.regions`（VULTRO_SYNC_REGIONS）控制。
      placement: { mode: "smart" },
    },
    // 不配置 d1：文档和 deployment 快照默认都在 Durable Object SQLite。
    // 需要 D1 时再加 `d1: { name, databaseId }` 与 `docstore: "d1"`。
    // 文件内容写入 R2；本地 `vite dev` 会自动启动 R2 模拟器。
    r2: { name: "vultro-play-storage" },
    // SyncDO 分片数量与 locationHint 列表。
    sync: { shards: 4, regions: "enam,weur,apac,eeur" },
    // Vectorize 绑定属于部署结构：需要时在这里显式写死索引名，
    // 例如 `vectorize: { index: "my-index" }`，或用 wrangler 扩展配置。
    // 默认不声明，运行时会走本地 / HTTP 适配器。
  },
  // Bun 运行时配置（本应用不使用，保留示例）：
  // bun: { port: 3000, hostname: "0.0.0.0", dataDir: ".vultro" },
});
