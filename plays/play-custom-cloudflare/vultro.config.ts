import { defineConfig } from "@vultro/core/config";
import { ROUTE_PREFIX } from "@vultro/play-shared/src/route-prefix";

/**
 * ============================================================================
 * play · Cloudflare runtime (frameworkEntry composition mode)
 * ============================================================================
 *
 * Business functions and the React UI both live in `plays/play-shared`; this
 * app demonstrates `cloudflare.frameworkEntry`: the framework-generated Worker
 * entry hands requests under `prefix` to the Vultro runtime and forwards
 * everything else to the default export of `src/index.ts` (the custom API).
 *
 * **frameworkEntry also requires the top-level `prefix`**: the framework uses it
 * to draw the routing boundary between the Vultro API and the custom entry, and
 * `resolveVultroConfig` fails when it is missing.
 *
 * `convexDir` points at `convex/` inside the shared package. The Vite plugin
 * resolves it to an absolute path and imports the shared modules directly when
 * generating the virtual entry; codegen also runs in the shared package
 * directory.
 */
export default defineConfig({
  convexDir: "../play-shared/convex",
  runtime: "cloudflare",
  prefix: ROUTE_PREFIX,
  cloudflare: {
    // Custom entry: every request outside prefix (TanStack Start SSR pages and
    // routes) is handled by it. TanStack Start auto-detects src/server.ts as its
    // custom server entry, so one file serves both frameworks.
    //
    // Note the assets config: in frameworkEntry mode the plugin forces
    // `not_found_handling: "none"` (requests that miss static files reach the
    // Worker, where the custom entry splits routes by prefix), so the SPA
    // fallback configured below is overridden.
    frameworkEntry: "src/server.ts",
    // Document store type is declared explicitly: this example uses DO SQLite,
    // so no pg / mysql2 driver is needed. Drivers are only required after
    // switching docstore to "postgres" / "mysql".
    docstore: "sqlite",
    // accountId is omitted: when empty, `wrangler deploy` reads
    // CLOUDFLARE_ACCOUNT_ID, which keeps a placeholder out of the generated
    // config (an explicit account_id wins over the env var and would point the
    // deploy at a non-existent account). Fill in the real value when a fixed
    // account is required.
    worker: {
      name: "play",
      compatibilityDate: "2026-11-23",
      // The browser side is a React SPA; the API / WebSocket paths are added to
      // `run_worker_first` automatically by `@vultro/vite-plugin`, so the app
      // never has to write them.
      assets: {
        html_handling: "auto-trailing-slash",
        not_found_handling: "single-page-application",
      },
      placement: { mode: "smart" },
    },
    // No d1 here: documents and deployment snapshots live in Durable Object
    // SQLite by default. File contents go to R2, and local `vite dev` starts an
    // R2 simulator automatically.
    r2: { name: "vultro-play-storage" },
    sync: { shards: 4, regions: "enam,weur,apac,eeur" },
  },
});
