import { createPlayViteConfig } from "@vultro/play-shared/vite";

/**
 * Node 运行时 app 的 Vite 配置。
 *
 * 共享配置在 `@vultro/play-shared/vite`；端口 8789 只用于本 app。
 */
export default createPlayViteConfig({ runtime: "node", port: 8789 });
