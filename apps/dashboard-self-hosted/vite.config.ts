import { fileURLToPath, URL } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * Vultro 自托管 Dashboard 的 Vite 配置。
 *
 * 这个应用是纯前端 SPA：它通过 HTTP + WebSocket 连接任意一个已部署的
 * Vultro / Convex 兼容后端，自身不需要 Worker 或数据库。因此这里只做
 * 三件事：
 *
 * 1. `tanstackRouter` 扫描 `src/routes/**` 生成 `src/routeTree.gen.ts`；
 * 2. `react()` 处理 JSX / Fast Refresh；
 * 3. `tailwindcss()` 编译 `@vultro/ui` 的 shadcn 主题与 Tailwind v4 工具类。
 *
 * 路由插件必须放在 `react()` 之前，否则生成的 route tree 里没有 React
 * 组件所需的转换结果。
 */
export default defineConfig({
  resolve: {
    // `@/` 是应用内部源码别名（tsconfig 的 paths 只影响类型检查，Vite dev
    // 的解析器不会读它）。显式配 alias 让 dev 与 build 使用同一套路径。
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  plugins: [
    tanstackRouter({
      target: "react",
      routesDirectory: "./src/routes",
      generatedRouteTree: "./src/routeTree.gen.ts",
      // 生成文件由插件维护，不需要用户手动确认。
      autoCodeSplitting: true,
    }),
    react(),
    tailwindcss(),
  ],
  server: {
    // 与官方 self-hosted dashboard 的 6790 端口保持相近，避免和 play（8787）
    // 冲突；可用 `bun run dev -- --port 6793` 覆盖。
    port: 6790,
  },
});
