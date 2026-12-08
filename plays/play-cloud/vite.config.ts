import { createPlayViteConfig } from "@vultro/play-shared/vite";

/**
 * Vite config for the Cloud (workerd) runtime app.
 *
 * Port 8790 belongs to this app alone so it never clashes with
 * Cloudflare(8787) / Bun(8788) / Node(8789).
 */
export default createPlayViteConfig({ port: 8790 });
