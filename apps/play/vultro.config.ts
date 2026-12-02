import { defineConfig } from "@vultro/cf/config";
import { ROUTE_PREFIX } from "./src/route-prefix.ts";

// `vultro.config.ts` 只描述**静态部署结构**（运行时、Worker 名、绑定、入口
// 选项）。`defineConfig` 是恒等函数；默认值 / 运行时预设 / 路径归一化由
// `@vultro/cf/config` 的 `resolveVultroConfig()` 在 Vite / Bun 读取时完成。
// 环境变量不在这里读取：它们由平台在运行时注入（`.dev.vars`、
// `wrangler secret put`、wrangler `vars` 或宿主进程环境）。
//
// 同一份配置也支持 `runtime: "cloudflare"`（见 `bun` 段）：`cloudflare` 与 `bun`
// 各自放平台专属配置，`runtime` 决定当前部署读取哪一段。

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
  entry: {
    // 后端接口挂在 `/v1` 下，页面资源仍在根路径。
    prefix: ROUTE_PREFIX,
    // 文档直接写 D1（带内存读缓存）；代码里传的是静态策略，不依赖构建机 env。
    docstore: "d1",
  },
  cloudflare: {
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
    // deployment 快照写穿到 D1；本地 `vite dev` 会按这个名称启动 D1 模拟库。
    // 生产部署前用 `wrangler d1 create` 创建数据库并替换这个 id；本地 dev
    // 允许保留占位值。分片数量等运行期参数由环境变量注入，不在构建期读取。
    d1: {
      name: "vultro-play",
      databaseId: "replace-with-database-id",
    },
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
