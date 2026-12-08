import { defineConfig, triggers } from "cf/config";

/**
 * ============================================================================
 * dashboard-self-hosted · Cloudflare 部署配置
 * ============================================================================
 *
 * 这个 app 是纯静态 SPA（Vite + TanStack Router），没有服务端代码：
 * - 构建产物 dist/ 全部作为 Workers Static Assets 托管；
 * - 没有匹配的静态文件时回退 index.html，由前端路由接管；
 * - 部署命令：bun run deploy（vite build + cf deploy dist）。
 *
 * 域名与「优选」：
 * - 规则层由下面的 Worker 路由提供（zone 为 vultro.app）；
 * - 解析层单独在 DNS 里配一条灰云 CNAME：
 *   dashboard-embedded → cdn.vultro.app，
 *   这样国内访客会命中 cdn.vultro.app 背后的优选边缘 IP；
 * - 两者必须同时存在：只有灰云 CNAME 时没有 Worker 处理请求，只有路由时
 *   DNS 仍由 Cloudflare 决定解析结果。详见技能 cf-fastip。
 */

/** Worker 名称，同时也是 workers.dev 子域与 Cloudflare 控制台里的标识。 */
const name = "vultro-dashboard";

/** 最终访问域名（优选入口）。 */
const hostname = "dashboard-embedded.vultro.app";

/*
 * 不写 accountId：仓库是公开的，账号 ID 属于私有信息。
 * 部署前在环境里指定即可：
 *   export CLOUDFLARE_ACCOUNT_ID=<你的账号 ID>
 * 或者把它放进已被 git 忽略的 .env / shell 配置里。
 */
export default defineConfig({
  worker: {
    name,
    // 新版 runtime 特性按日期启用；部署时 Cloudflare 会拒绝未来日期。
    compatibilityDate: "2026-12-08",
    assets: {
      // SPA：没有匹配的静态文件时返回 index.html，交给 TanStack Router。
      notFoundHandling: "single-page-application",
      htmlHandling: "auto-trailing-slash",
    },
    // 规则层：把该主机名的所有请求交给这个 Worker。
    // 注意这里用 fetch 路由（Worker route）而不是 domains（自定义域），
    // 否则 Cloudflare 会自动建一条橙云解析，优选就失效了。
    triggers: [triggers.fetch({ pattern: hostname + "/*", zone: "vultro.app" })],
  },
});
