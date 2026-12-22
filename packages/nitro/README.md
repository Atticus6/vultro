# @vultro/nitro

[简体中文](README.zh-CN.md)

Run a project's `convex/` directory inside Nitro on Bun, Node.js, or Cloudflare Workers. The module discovers functions, schema, component declarations, cron definitions, and HTTP actions and includes them in the Nitro server build. Install `@vultro/nitro` in your app, or declare `"@vultro/nitro": "workspace:*"` when developing in this repository.

## Nitro and Vite

```ts
// nitro.config.ts
import { defineConfig } from "nitro";
import { vultroNitro } from "@vultro/nitro";

export default defineConfig({
  preset: "bun",
  modules: [vultroNitro({ prefix: "/convex" })],
});
```

```ts
// vite.config.ts
import { defineConfig } from "vite";
import { nitro } from "@vultro/nitro/vite";

export default defineConfig({ plugins: [nitro()] });
```

Use `bun --bun vite dev` and `bun --bun vite build` for Bun workflows. In a Node.js workflow use Node.js 22.22.0 or later for the current Nitro dependency. In development, the non-Worker SQLite adapter follows the process running Vite; builds select Bun for the `bun` preset or Node.js for `node-server`.

`prefix` defaults to the root path. With a `/convex` prefix, the health check is `/convex/health`, HTTP actions are under `/convex/_http/`, and WebSocket sync uses `/convex/api/:version/sync`. The Vite wrapper supplies a default `VITE_CONVEX_URL` from the mount path (including Nitro's `baseURL`), leaving any explicit environment value in place. Resolve it in browser code before constructing the Convex client:

```ts
import { ConvexReactClient } from "convex/react";

const deploymentUrl = new URL(
  import.meta.env.VITE_CONVEX_URL,
  window.location.origin,
).href.replace(/\/+$/, "");
const convex = new ConvexReactClient(deploymentUrl);
```

During development, Nitro prints a Dashboard link and writes `.vultro/agent/status.json` when the backend is healthy so `vultro mcp` can discover it. Nitro also injects the hosted DevTools script into HTML by default. Use `vultroNitro({ prefix: "/convex", devtools: false })` to disable it or use the [standalone DevTools plugin](../devtools/README.md) instead. For scaffolding, standalone builds, and MCP, see the [CLI guide](../cli/README.md).

## Storage and configuration

| Setting                                       | Effect                                                                                                                                |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `CONVEX_SQLITE_PATH`                          | Bun/Node SQLite file; defaults to `.vultro/data/convex.sqlite`. Use `:memory:` for a temporary database.                              |
| `CONVEX_STORAGE_DIR`                          | Bun/Node file storage; defaults to `<sqlite-path>.files`. An in-memory database uses a temporary directory unless a directory is set. |
| `CONVEX_URL`                                  | Public base URL used for generated storage URLs; if omitted, those URLs are relative. The runtime adds the mount prefix.              |
| `CONVEX_ADMIN_TOKEN`                          | Key used by the Dashboard and management APIs. The development runtime can allow local connections without a configured key.          |
| `CONVEX_CLOUD_URL`, `VULTRO_AUTH_PRIVATE_KEY` | Optional Convex Auth settings. The public URL must include the mount prefix. See the [Auth demo](../../plays/demo/README.md).         |

For Cloudflare Workers, use the `cloudflare-module` preset. The module adds Nitro's `$DurableObject` binding and SQLite migration, and an R2 binding named `VULTRO_R2` by default. The default bucket name is `<worker-name>-files`; override it or the binding name with `vultroNitro({ cloudflare: { r2Binding, r2Bucket } })`. HTTP and WebSocket traffic are routed through the Durable Object, which stores documents and file metadata in SQLite; file bytes go to R2. Cloudflare Pages cannot provide the required Durable Object from its own build.

Static cron definitions are read from the root `convex/crons.ts`. To schedule work in a component, target a registered root mutation or action that delegates to the component.

See the [Demo](../../plays/demo/README.md) for a runnable configuration. From the repository root, run `bun run --filter @vultro/nitro test` to test the integration.
