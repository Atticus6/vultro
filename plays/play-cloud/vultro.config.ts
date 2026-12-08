import { defineConfig } from "@vultro/core/config";
import { ROUTE_PREFIX } from "@vultro/play-shared/src/route-prefix";

/**
 * ============================================================================
 * play · Cloud (workerd) runtime
 * ============================================================================
 *
 * Business functions and the React UI live in `plays/play-shared`; this app uses
 * `@vultro/runtime-cloud`, a slimmed-down build on top of `cloudflare/workerd`:
 * - dev: `vultro dev` bundles the worker through `@vultro/vite-plugin` and
 *   starts a local `workerd`;
 * - build: `vite build` produces `dist/client` plus a standard Cloudflare Worker
 *   at `dist/server/index.js` (including `.wasm`).
 */
export default defineConfig({
  convexDir: "../play-shared/convex",
  runtime: "cloud",
  prefix: ROUTE_PREFIX,
  cloud: {
    port: 8790,
    hostname: "127.0.0.1",
    dataDir: ".vultro",
    r2: true,
  },
});
