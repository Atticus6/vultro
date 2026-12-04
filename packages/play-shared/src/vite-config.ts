import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { vultro } from "@vultro/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * play 三个运行时 app 共用的 Vite 配置工厂。
 *
 * Vite 同时构建两个环境：
 * - 浏览器端：index.html -> src/main.tsx -> 共享的 `src/client.tsx`；
 * - 服务端：由 `@vultro/vite-plugin` 在编译期注入虚拟入口。
 *
 * `@cloudflare/vite-plugin` 由应用安装且直接 `cloudflare()` 即可；
 * 本地持久化目录由 `vultro()` 内部重定向到 `.vultro/state`。runtime 不是
 * cloudflare 时由 `vultro()` 在 `config` 钩子里禁用 Cloudflare 插件。
 * 应用只需要在 `vite.config.ts` 里调用 `createPlayViteConfig({ port })`。
 */

/** `createPlayViteConfig` 的选项。 */
export interface PlayViteConfigOptions {
  /** 当前应用的 Vite dev server 端口；三个运行时各用一个端口，避免测试互相复用。 */
  port: number;
}

/**
 * 三个 play 运行时 app 共用的 Vite 配置。
 *
 * 配置本身只关心「前端 + Vultro 插件」；具体跑哪个运行时由各自的
 * `vultro.config.ts` 决定，Cloudflare 本地持久化目录也由
 * `@vultro/vite-plugin` 内部处理。
 */
export function createPlayViteConfig(options: PlayViteConfigOptions) {
  return defineConfig({
    plugins: [
      // 监听共享的 convex/，文件变化后自动重跑 vultro codegen。
      // WASM 处理由插件内部按 `vultro.config.ts` 的 runtime 自动启用：
      // Bun / Node 内嵌 WebAssembly.Module，Cloudflare 保留原生 `.wasm` 导入。
      vultro(),
      react(),
      tailwindcss(),
      // @cloudflare/vite-plugin 由应用安装；本地持久化目录由 vultro()
      // 在 configResolved 阶段重定向到 .vultro/state，这里无需传选项。
      cloudflare(),
    ],
    server: {
      port: options.port,
      // CORS 统一由运行时里的 @vultro/core（Hono cors）处理，dev 与生产
      // 走同一套 header；关闭 Vite 自带 CORS，避免两套规则互相覆盖。
      cors: false,
    },
  });
}
