import { defineConfig } from "nitro";

/**
 * dashboard-self-hosted 的 Nitro 配置：使用 Cloudflare Workers 预设构建 Vite SPA。
 *
 * - Vite 负责客户端资源与 index.html，Nitro 把静态文件与 Worker 入口输出到 `.output/`；
 * - Nitro 的默认 renderer 对未命中的路径回退到 index.html，保留 TanStack Router 的 history 路由；
 * - Worker 名称与 dashboard-embedded.vultro.app 的 fetch route 沿用原 cloudflare.config.ts，
 *   避免与托管控制台的 vultro-dashboard-web Worker 互相覆盖；
 * - 部署时由 `bun run deploy` 调用 Wrangler，并读取 `.output/server/wrangler.json`。
 */
export default defineConfig({
  preset: "cloudflare-module",
  // 固定兼容日期，保证本地 Miniflare、构建产物与线上使用同一套 Workers API 行为。
  compatibilityDate: "2026-12-08",
  // Vite 产出的带 hash 静态资源使用缓存；入口 HTML 不套用此规则。
  routeRules: {
    "/assets/**": {
      headers: { "cache-control": "public, max-age=0, s-maxage=86400" },
    },
  },
  cloudflare: {
    wrangler: {
      // Worker 名称同时决定 workers.dev 子域与控制台中的标识，需与托管控制台区分。
      name: "vultro-dashboard-self-hosted",
      // Nitro 的 Worker 运行时会引用 process / Buffer 等 Node 兼容接口。
      compatibility_flags: ["nodejs_compat"],
      // 用 Worker route 而不是 custom domain，保留由灰色云 CNAME 解析到优选 IP 的能力。
      routes: [
        {
          pattern: "dashboard-embedded.vultro.app/*",
          zone_name: "vultro.app",
        },
      ],
    },
  },
});
