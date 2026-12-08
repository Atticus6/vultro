import { createPlayViteConfig } from "@vultro/play-shared/vite";

/**
 * Vite config for the Cloudflare runtime app.
 *
 * The shared frontend / Vultro plugin config lives in
 * `@vultro/play-shared/vite`; only the dev server port is declared here. The
 * runtime is selected by `runtime: "cloudflare"` in `vultro.config.ts`.
 */
export default createPlayViteConfig({ port: 8787 });
