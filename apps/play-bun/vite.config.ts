import { createPlayViteConfig } from "@vultro/play-shared/vite";

/**
 * Bun 运行时 app 的 Vite 配置。
 *
 * 共享配置在 `@vultro/play-shared/vite`；端口 8788 只用于本 app，
 * 避免和 Cloudflare / Node app 的 Playwright 服务互相复用。
 */
export default createPlayViteConfig({ runtime: "bun", port: 8788 });
