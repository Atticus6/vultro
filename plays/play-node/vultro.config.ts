import { defineConfig } from "@vultro/core/config";
import { ROUTE_PREFIX } from "@vultro/play-shared/src/route-prefix";

/**
 * ============================================================================
 * play · Node runtime
 * ============================================================================
 *
 * Business functions and the React UI live in `plays/play-shared`; this app
 * only declares the Node runtime configuration. `vultro dev` starts the Vite
 * frontend plus a real Node child process (`node:http` + `node:sqlite` + `ws`),
 * and Vite proxies `/v1/*` to it.
 */
export default defineConfig({
  convexDir: "../play-shared/convex",
  runtime: "node",
  prefix: ROUTE_PREFIX,
  node: {
    port: 3000,
    hostname: "0.0.0.0",
    dataDir: ".vultro",
  },
});
