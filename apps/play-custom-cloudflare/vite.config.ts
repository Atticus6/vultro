import { defineConfig } from "vite";
import { vultro } from "@vultro/vite-plugin";
import { cloudflare } from "@cloudflare/vite-plugin";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

/**
 * Cloudflare 运行时 app 的 Vite 配置（frameworkEntry + TanStack Start）。
 *
 * 插件顺序遵循 TanStack Start 官方 Cloudflare 指南：
 * `cloudflare()` 在前并声明 ssr 环境，`tanstackStart()` 次之，`react()` 最后。
 * `vultro()` 带 enforce: "pre"，放在最前保证 codegen 先于一切。
 *
 * 端口 8791 专用于本 app，避免和 Cloudflare(8787) / Bun(8788) /
 * Node(8789) / Cloud(8790) 冲突。
 */
export default defineConfig({
  plugins: [
    vultro(),
    cloudflare({ viteEnvironment: { name: "ssr" } }),
    tanstackStart(),
    react(),
    tailwindcss(),
  ],
  server: {
    port: 8791,
    // CORS 统一由运行时里的 @vultro/core（Hono cors）处理，dev 与生产
    // 走同一套 header；关闭 Vite 自带 CORS，避免两套规则互相覆盖。
    cors: false,
  },
});
