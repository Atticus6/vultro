import { defineConfig } from "@vultro/core/config";
import { ROUTE_PREFIX } from "@vultro/play-shared/src/route-prefix";

/**
 * ============================================================================
 * play · Bun runtime
 * ============================================================================
 *
 * Business functions and the React UI live in `plays/play-shared`; this app
 * only declares the Bun runtime configuration. `vultro dev` starts the Vite
 * frontend plus a real Bun child process (`Bun.serve` + `Bun.SQL`), and Vite
 * proxies `/v1/*` to it.
 */
export default defineConfig({
  convexDir: "../play-shared/convex",
  runtime: "bun",
  prefix: ROUTE_PREFIX,
  bun: {
    port: 3000,
    hostname: "0.0.0.0",
    dataDir: ".vultro",
  },
});
