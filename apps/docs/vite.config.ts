import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { docsContentPlugin } from "./vite-plugin-docs-content.ts";

/**
 * Vultro 文档站的 Vite 配置。
 *
 * 这是一个 **纯静态站点**：没有后端，也没有运行时 SSR。
 *
 * 构建分三步：
 * 1. `vite build`：生成 `dist/`（客户端 JS/CSS + index.html 模板）；
 * 2. `vite build --ssr src/entry-server.tsx`：生成 `dist-server/` 里的
 *    SSR 渲染入口；
 * 3. `bun scripts/prerender.ts`：遍历所有文档 URL，把 React 渲染结果写进
 *    `dist/**\/index.html`，完成真正的静态生成（SSG）。
 *
 * `docsContentPlugin` 在每次构建前把 Markdown 编译成
 * `src/generated/docs.json`，开发时也会监听内容变化自动刷新。
 */
export default defineConfig({
  plugins: [react(), tailwindcss(), docsContentPlugin()],
  resolve: {
    // @vultro/ui 与文档站各自依赖 React，避免 SSR 构建解析出两份 React。
    dedupe: ["react", "react-dom"],
  },
  ssr: {
    // @vultro/ui 直接导出 TSX 源码，SSR 构建必须把它打包进产物，
    // 不能交给 Node 在运行时 import（Node 不认识 TSX）。
    noExternal: ["@vultro/ui"],
  },
  server: {
    port: 6791,
  },
  preview: {
    port: 6791,
  },
  build: {
    // 文档站的静态资源较小，关闭 sourcemap，减小产物。
    sourcemap: false,
  },
});
