import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { nitro } from "@vultro/nitro/vite";
import { defineConfig } from "vite";

/**
 * Vultro 自托管控制台的 Vite + Nitro 构建配置。
 *
 * 应用本身仍然是纯前端 SPA：连接登录页填写的任意 Vultro / Convex 兼容部署，
 * 不包含自己的业务后端。这里的 Nitro 插件只负责提供统一的开发服务，并在构建时
 * 输出 Cloudflare Workers 预设的 `.output/`（静态资源 + Worker 入口）。
 *
 * 1. `tanstackRouter` 扫描 `src/routes/**` 并生成 `src/routeTree.gen.ts`；
 * 2. `react()` 处理 JSX / Fast Refresh；
 * 3. `tailwindcss()` 编译 `@vultro/ui` 的 shadcn 主题和 Tailwind v4 工具类；
 * 4. `nitro()` 把 Vite 客户端构建与 Nitro 服务端渲染模板串起来。
 *
 * 路由插件必须在 `react()` 之前，否则生成的 routeTree 缺少 JSX 转换结果。
 */
export default defineConfig({
  resolve: {
    tsconfigPaths: true,
  },
  plugins: [
    tanstackRouter({
      target: "react",
      routesDirectory: "./src/routes",
      generatedRouteTree: "./src/routeTree.gen.ts",
      // Generated files are maintained by the plugin; no user confirmation needed.
      autoCodeSplitting: true,
    }),
    react(),
    tailwindcss(),
    nitro(),
  ],
  server: {
    // Close to the official self-hosted dashboard's port 6790 so it does not clash with play (8787);
    // override with `bun run dev -- --port 6793`.
    port: 6790,
  },
});
