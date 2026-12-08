import { defineConfig } from "@vultro/core/config";
import { sqliteStore } from "@vultro/docstore-sqlite";
import { r2Storage } from "@vultro/storage-r2";
import { ROUTE_PREFIX } from "@vultro/play-shared/src/route-prefix";

/**
 * ============================================================================
 * play · Cloudflare runtime
 * ============================================================================
 *
 * Business functions and the React UI both live in `plays/play-shared`; this
 * app only describes the Cloudflare deployment shape (worker name, DO / R2 /
 * sync bindings).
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
    // Optional: Cloudflare account id. Emitted as the wrangler `account_id`;
    // when omitted, `wrangler deploy` reads the CLOUDFLARE_ACCOUNT_ID env var.
    accountId: "your-account-id",
    // Every backend is its own package, imported on demand:
    // - file storage: @vultro/storage-r2 / -local / -s3
    // - document store: @vultro/docstore-sqlite / -d1 / -postgres / -mysql
    // Leave them out to use the runtime defaults (CF: DO SQLite + R2,
    // Bun/Node: SQLite + folder).
    storage: r2Storage(),
    docStore: sqliteStore(),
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
