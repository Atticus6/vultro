import { createPlayViteConfig } from "@vultro/play-shared/vite";

/**
 * Cloudflare 运行时 app 的 Vite 配置。
 *
 * 共享的前端 / Vultro 插件配置在 `@vultro/play-shared/vite`；这里只声明
 * 本 app 的 dev server 端口。运行时由 `vultro.config.ts` 的
 * `runtime: "cloudflare"` 决定。
 */
export default createPlayViteConfig({ runtime: "cloudflare", port: 8787 });
