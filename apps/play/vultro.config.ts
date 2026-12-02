import { defineConfig } from "@vultro/cf/config";
import { ROUTE_PREFIX } from "./src/route-prefix.ts";

// `vultro.config.ts` 只描述**静态部署结构**（Worker 名、绑定、入口选项）。
// 环境变量不在这里读取：它们由 Cloudflare 在运行时注入（`.dev.vars`、
// `wrangler secret put` 或 wrangler `vars`），构建期读到的是构建机环境，
// 与线上实际值可能不一致。

/**
 * ============================================================================
 * play 应用的 Vultro 配置
 * ============================================================================
 *
 * 这一个文件同时承担三件事：
 *
 * 1. **应用配置**：Worker 名称、入口、存储与同步选项；
 * 2. **注入 wrangler 配置**：`defineConfig` 生成 `wrangler.jsonc`，自动声明
 *    VultroDO / VultroSyncDO、D1 / R2 / DO / 同步分片绑定；
 * 3. **入口选项**：`entry` 省略时，`@vultro/vite-plugin` 会在 Vite 编译期
 *    注入虚拟入口 `virtual:vultro/entry`，用户不需要在 `src/index.ts` 里
 *    手写 import 全部业务模块 + createRuntime 的模板代码。
 *
 * API 路由前缀从 `src/route-prefix.ts` 读取，前后端共用同一个常量。
 */
export default defineConfig({
  // `convex/` 相对项目根目录；Vite 插件也会读取这份配置定位 codegen 根目录。
  convexDir: "convex",
  entry: {
    // 后端接口挂在 `/v1` 下，页面资源仍在根路径。
    prefix: ROUTE_PREFIX,
    // 文档直接写 D1（带内存读缓存）；代码里传的是静态策略，不依赖构建机 env。
    docstore: "d1",
  },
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
});
