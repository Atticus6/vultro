import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * `apps/dashboard-embedded` 是一个 **纯前端** 应用：
 *
 * - 没有 Worker / Durable Object 代码，`vite build` 的产物可以部署到任何静态托管
 *   （Cloudflare Pages、Workers Assets、Nginx 等）；
 * - 通过 `/_dashboard/api/*` 连接任意 Vultro deployment，因此天然支持跨域；
 * - 默认 dev 端口固定为 5174，和后端 `/_dashboard/api/*` 的默认 CORS
 *   白名单一致，本地开发时可以直接用 `?deploymentUrl=http://localhost:8787`
 *   连接 `apps/play`。
 *
 * 路由使用 History API（`/data`、`/functions`、`/logs` ...），
 * 与 Convex embedded dashboard 的页面 key 对齐；Vite 默认的 SPA fallback
 * 会把未知路径回退到 index.html。
 */
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5174,
    strictPort: true,
  },
  preview: {
    port: 5174,
    strictPort: true,
  },
  build: {
    // 单页应用：产物直接放进 dist，交给任意静态服务器。
    outDir: "dist",
    emptyOutDir: true,
  },
});
