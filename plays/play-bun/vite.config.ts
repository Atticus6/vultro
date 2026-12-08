import { createPlayViteConfig } from "@vultro/play-shared/vite";

/**
 * Vite config for the Bun runtime app.
 *
 * The shared config lives in `@vultro/play-shared/vite`; port 8788 belongs to
 * this app alone so Playwright servers of the Cloudflare / Node apps are never
 * reused across each other.
 */
export default createPlayViteConfig({ port: 8788 });
