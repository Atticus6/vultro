import { createPlayViteConfig } from "@vultro/play-shared/vite";

/**
 * Cloud（workerd）运行时 app 的 Vite 配置。
 *
 * 端口 8790 专用于本 app，避免和 Cloudflare(8787) / Bun(8788) / Node(8789) 冲突。
 */
export default createPlayViteConfig({ port: 8790 });
