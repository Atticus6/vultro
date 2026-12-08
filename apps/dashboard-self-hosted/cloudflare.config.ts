import { defineConfig, triggers } from "cf/config";

/**
 * ============================================================================
 * dashboard-self-hosted · Cloudflare deployment config
 * ============================================================================
 *
 * This app is a pure static SPA (Vite + TanStack Router) with no server code:
 * - the build output in dist/ is served entirely as Workers Static Assets;
 * - unmatched static files fall back to index.html and the client router takes over;
 * - deploy command: bun run deploy (vite build + cf deploy dist).
 *
 * Domain and "fast IP" preference:
 * - the rule layer is the Worker route below (zone vultro.app);
 * - the resolution layer is a separate grey-cloud CNAME in DNS:
 *   dashboard-embedded → cdn.vultro.app，
 *   so visitors in mainland China hit the preferred edge IPs behind cdn.vultro.app;
 * - both must exist: with only the grey-cloud CNAME no Worker handles the request, and with only
 *   the route DNS resolution is still decided by Cloudflare. See the cf-fastip skill.
 */

/** Worker name, which is also the workers.dev subdomain and the identifier in the Cloudflare dashboard. */
const name = "vultro-dashboard";

/** Final public domain (the preferred entry point). */
const hostname = "dashboard-embedded.vultro.app";

/*
 * accountId is omitted: the repository is public and account IDs are private.
 * Specify it in the environment before deploying:
 *   export CLOUDFLARE_ACCOUNT_ID=<your account ID>
 * or put it in a git-ignored .env / shell config.
 */
export default defineConfig({
  worker: {
    name,
    // Newer runtime features are enabled by date; Cloudflare rejects future dates at deploy time.
    compatibilityDate: "2026-12-08",
    assets: {
      // SPA: unmatched static files return index.html and TanStack Router takes over.
      notFoundHandling: "single-page-application",
      htmlHandling: "auto-trailing-slash",
    },
    // Rule layer: hand every request for this hostname to this Worker.
    // A fetch route (Worker route) is used here instead of domains (custom domain),
    // otherwise Cloudflare adds an orange-cloud record automatically and the fast-IP setup breaks.
    triggers: [triggers.fetch({ pattern: hostname + "/*", zone: "vultro.app" })],
  },
});
