import { createPlayViteConfig } from "@vultro/play-shared/vite";

/**
 * Vite config for the Node runtime app.
 *
 * The shared config lives in `@vultro/play-shared/vite`; port 8789 belongs to
 * this app alone.
 */
export default createPlayViteConfig({ port: 8789 });
