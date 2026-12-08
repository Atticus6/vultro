# @vultro/play-shared

Business code shared by every play example:

```text
convex/           Convex functions, schema, components and _generated
src/              React UI (App / FilesPage / client / route-prefix / styles)
components/       Convex component example (counter)
test/             unit tests for the business functions (bun:test + @vultro/test)
e2e/              Playwright page tests (shared by every app)
scripts/          official Convex client E2E scripts
src/vite-config.ts Vite config factory shared by every app
```

## Runtime apps

- `plays/play-cloudflare`: `http://localhost:8787`
- `plays/play-bun`: `http://localhost:8788`
- `plays/play-node`: `http://localhost:8789`

Every app's `vultro.config.ts` points `convexDir` at this package's `convex/`, and
`@vultro/vite-plugin` injects the virtual entry at compile time.

## Workflow component

`convex/convex.config.ts` mounts the official Workflow component straight from the npm
package:

```ts
import workflow from "@convex-dev/workflow/convex.config";
app.use(workflow);
```

`vultro codegen` resolves npm component packages recursively (including the
internally mounted `@convex-dev/workpool` / `@convex-dev/batch-worker`) and registers
the compiled component modules in `node_modules/.vultro/components.manifest.json`.
`test/workflow.test.ts` uses the real workflow / workpool component modules and covers
the official client's start, status, list, listSteps, sendEvent, createEvent, cancel,
restart, cleanup and onComplete, plus the runQuery / runMutation / runAction / sleep /
awaitEvent / runWorkflow step APIs.

## Tests

```bash
# unit tests for the shared business functions
bun test

# Playwright per runtime
cd plays/play-cloudflare && bun run test:playwright
cd plays/play-bun && bun run test:playwright
cd plays/play-node && bun run test:playwright
```

Install the browser before running Playwright for the first time:

```bash
bunx playwright install chromium
```

## Dashboard

The local dashboard connects to any app through `_system/frontend/*`. In local
development requests from this machine are **allowed directly** (the bun/node runtime
mounts on Vite middleware, and Cloudflare dev gets a trust variable injected by the Vite
plugin), so no environment variable is needed.

Production must set `VULTRO_ADMIN_TOKEN` (`Authorization: Convex <key>`).
