import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * Vite 同时构建两个环境：
 * - 浏览器端：index.html -> src/client.tsx（React todo list）
 * - Worker 端：src/index.ts（Convex 兼容后端）
 *
 * @cloudflare/vite-plugin 会把客户端产物作为 Worker 的静态资源发布，
 * 生产环境由 Cloudflare Assets 直接服务，开发环境由 Vite dev server 服务。
 */
export default defineConfig({
  plugins: [react(), tailwindcss(), cloudflare()],
});
