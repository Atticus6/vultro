# @vultro/vite-plugin

A Vite plugin that runs `vultro codegen` automatically whenever sources under `convex/` change.

`convex/_generated/` is derived by `vultro codegen` from the current modules and schema:
adding a function file, removing an export, or adding a table in `schema.ts` all require a
new generation, otherwise TypeScript and the runtime see a stale API. This plugin wires
generation into the Vite dev server, so no separate `vultro codegen --watch` process is
needed.

## Usage

```bash
bun add -d @vultro/vite-plugin
```

```ts
// vite.config.ts
import { vultro } from "@vultro/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    // Keep it first: generation finishes while the dev server starts
    vultro(),
    // ...other plugins
  ],
});
```

The plugin automatically:

- generates once when dev starts (`configureServer` is async, so serving begins after
  generation finishes);
- watches `<root>/convex/` and regenerates (debounced) after files are added / changed /
  removed;
- generates once more before a build (disable with `build: false`);
- on failure only logs the error and keeps the dev server running, retrying on the next
  save; a failed generation during a build aborts the build.

## DevTools overlay

```ts
import { vultro, vultroDevTools } from "@vultro/vite-plugin";

export default defineConfig({
  plugins: [vultro(), vultroDevTools()],
});
```

`vultroDevTools()` adds a floating overlay to the app in **development only**. It
patches `window.WebSocket` before the app boots, decodes the sync protocol and shows
the traffic the client is actually generating:

- **Activity** — queries, mutations and actions with args, results, errors, duration
  and the log lines of each call, filterable by kind and searchable across
  path / args / result / error / logs;
- **Subscriptions** — the live queries the client currently holds, with update counts
  and the latest value;
- **Performance** — p50 / p95 / p99 and operation counts per kind, plus the slowest
  operations;
- **Logs** — every captured `console.log` / `warn` / `error` line, linked to the call
  that produced it.

Toggle with **Ctrl/Cmd + Shift + D** or the floating button. The panel renders in a
shadow root, so the host page's CSS cannot break it and it cannot leak styles into the
host page.

```ts
vultroDevTools({
  enabled: true, // default; only consulted in development
  position: "bottom-right", // "bottom-left" | "top-right" | "top-left"
});
```

The plugin only applies to `vite` in `development` mode: `vite build` and
`vite preview` (or a custom mode such as `staging`) never inject it, so a production
bundle contains zero DevTools bytes. It is a separate plugin on purpose — projects that
do not want an overlay simply do not add it.

DevTools shows the **client's** traffic. To inspect the database from the server side,
use the dashboard link the plugin prints (see above); the two complement each other.

## Dashboard link

Once the dev server is listening, the plugin prints one extra line under Vite's own
`Local:` line:

```text
  ➜  Dashboard: https://dashboard-embedded.vultro.app/?url=http%3A%2F%2Flocalhost%3A8788&key=local
```

In a terminal it is an OSC 8 hyperlink (clickable in iTerm2, kitty, WezTerm, Ghostty, the
VS Code terminal, ...); when stdout is redirected it degrades to the bare URL so log files
contain no control characters.

The link is a deep link into `apps/dashboard-self-hosted`: that app reads `url` / `key`
from the query string while booting and rewrites the address bar with
`history.replaceState`, so one click opens an already-connected dashboard instead of the
login form. The deployment address includes the route prefix (`/v1` in the play apps), so
the dashboard appends `/api/*` to the right place.

The key is the literal `local` while local trust is on — the dev default, where the
backend accepts requests from this machine without credentials — which keeps a real
`VULTRO_ADMIN_TOKEN` out of the terminal scrollback and the browser history. Only
`runtime: "cloud"` combined with `--host` loses that trust (the plugin then strips
`VULTRO_TRUST_LOCALHOST`); there the configured token is used, and without one the link is
printed without a key so the dashboard shows its login form.

Set `dashboardUrl` to your own deployment of `apps/dashboard-self-hosted`, or to `false`
to print nothing.

## Options

| Option            | Default                | Description                                                     |
| ----------------- | ---------------------- | --------------------------------------------------------------- |
| `root`            | Vite `root`            | Project root (the directory containing `convex/`)               |
| `convexDir`       | `<root>/convex`        | The `convex/` directory; relative paths resolve against `root`  |
| `staticApi`       | `false`                | Passed through to `vultro codegen --static-api`                 |
| `staticDataModel` | `false`                | Passed through to `vultro codegen --static-data-model`          |
| `typecheck`       | `false`                | Whether to type check after generating (on every save is slow)  |
| `debounceMs`      | `120`                  | Watcher event coalescing window                                 |
| `build`           | `true`                 | Whether to generate once before a build                         |
| `watch`           | `[]`                   | Extra directories to watch, e.g. a Convex component's `convex/` |
| `bunBinary`       | `VULTRO_BUN` or `bun`  | The Bun executable (used by the child-process strategy)         |
| `cliEntry`        | resolved automatically | CLI entry override, for tests                                   |
| `strategy`        | `auto`                 | `auto` / `api` / `process`, see the next section                |
| `configFile`      | `vultro.config.ts`     | Reads the app config; pass `false` to disable                   |
| `dashboardUrl`    | `dashboard-embedded`   | Prints the hosted dashboard link; `false` disables              |
| `verbose`         | `false`                | Log details such as "generated files already up to date"        |
| `onGenerated`     | —                      | Called after every generation                                   |
| `onError`         | —                      | Called when generation fails                                    |

> With `runtime: "cloud"` and a custom entry, only the entry file itself and
> `convex/` trigger a workerd reload; for other files the entry imports, add their
> directory to `watch` explicitly, otherwise workerd keeps running the old output after
> an edit.

## Execution strategy: API or child process

`@vultro/cli` loads the user's `convex/*.ts` through a real `import()` to read function
metadata, so whether the in-process API can be reused depends entirely on whether the
runtime can invalidate its module cache:

- **Bun**: the result of `import()` is recorded in `require.cache`, and the CLI drops the
  project sources' cache entries before loading, so the next import reads them from disk
  again. On Bun the plugin calls the `generate()` API directly by default
  (`strategy: "auto"`), with no child-process startup cost.
- **Node**: the ESM cache is neither exposed nor invalidatable; a second `import()` in the
  same process always returns the old module (changing the file or adding a query
  parameter makes no difference). Vite's config loader — for both `vite dev` and
  `vite build` — runs on Node, so a separate `bun vultro codegen` child process is the
  only way to get a clean module graph.

Both paths produce the same `CodegenRunResult`, so callers never need to tell them apart.
`strategy: "api"` / `"process"` forces one (mainly for tests and troubleshooting).

## Reading vultro.config.ts and compile-time injection

`vite.config.ts` does **not** need to import `vultro.config.ts`; the plugin reads
`<root>/vultro.config.ts` itself (change the path with `configFile`, disable with
`false`):

```ts
import { cloudflare } from "@cloudflare/vite-plugin";
import { vultro } from "@vultro/vite-plugin";

export default defineConfig({
  plugins: [vultro(), cloudflare()],
});
```

`@cloudflare/vite-plugin` is installed by the app itself, so a plain `cloudflare()` call is
enough. In `configResolved` Vultro redirects that plugin's default `.wrangler/state` to
`.vultro/state` (Miniflare appends `v3`), which unifies the local data directory of all
three runtimes.

The plugin does three things inside Vite's `config` hook:

1. normalize the user config with `resolveVultroConfig()` (`defineConfig` is only the
   identity function; defaults / runtime presets / path resolution all live in the
   resolver, much like Nitro's `loadOptions`), then apply the non-enumerable metadata
   attached to the result:
   - `runtime`: `cloudflare` / `bun` / `node`; the CLI can override it through
     `VULTRO_RUNTIME` (`vultro dev --bun`), which beats the config file, default `node`;

- `convexDir`: the `convex/` directory used by codegen and the watcher;
  - `entryPath`: the virtual entry `virtual:vultro/entry` (or a custom entry path);
  - `entryOptions`: options such as `prefix` / `docstore` passed to `createRuntime`;

2. adapt the config to the installed plugin major:
   - v2: write the project's `cloudflare.config.ts` (camelCase, build-output ready) so
     `cf deploy` and the plugin read one current file;
   - v1 (or an undetectable install): merge Vultro's `run_worker_first` routes into
     the wrangler config and write it to `node_modules/.vultro/vultro-wrangler.jsonc`,
     pointing `CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH` at it;

The hidden file sits at the project root instead of in `.wrangler/` because the Cloudflare
plugin looks for `.dev.vars` in the **directory that holds the wrangler config file**;
putting the config in a subdirectory would break the root `.dev.vars`. The file name
deliberately is not `wrangler.jsonc`.

The final deployment config still only exists in the build output:

```text
dist/play/wrangler.json
cloudflare.config.ts            # generated from vultro.config.ts for plugin v2 / cf deploy
```

`vultro({ config })` still accepts a preloaded config object (for tests or unusual launch
setups); only when it is omitted does the plugin read the file.

When `runtime` in `vultro.config.ts` is not `"cloudflare"` (for example `"bun"`), the plugin
removes every hook from the `@cloudflare/vite-plugin` object (both the automatically
mounted one and an explicit `cloudflare()` from the app), making it inert for this Vite
lifecycle: the same `vite.config.ts` builds a Cloudflare Worker and also works under the
Bun runtime, with no conditional spreading of the Cloudflare plugin.

Dev mode for `runtime: "bun"` / `"node"` starts no child process and creates no Unix
socket:

1. generate `node_modules/.vultro/bun-entry.ts` / `node-entry.ts`, which only exports the
   runtime;
2. load the runtime inside the dev server process through Vite's `ssrLoadModule`;
3. the connect middleware calls `runtime.handle()` directly, and WebSocket upgrades reuse
   Vite's own `httpServer`;
4. pages and HMR are still served by Vite; a convex file change only reloads the runtime.

`runtime: "bun"` requires Vite itself to run on Bun; the `play-bun` dev script uses
`vultro dev --bun`.

`vite build` for `runtime: "bun"` / `"node"` matches the Worker build and emits two parts:

```text
dist/client/          frontend static assets
dist/server/index.js  Bun / Node server (API + static hosting of dist/client)
dist/server/assets/   server code-split chunks
```

- `runtime: "bun"` → `@vultro/runtime-bun` (`Bun.serve` + `Bun.SQL`);
- `runtime: "node"` → `@vultro/runtime-node` (`node:http` + `node:sqlite` + `ws`);
- the server bundles only the current runtime's adapter: Node never pulls in `Bun.SQL` /
  `Bun.serve`, and Bun never pulls in `node:sqlite` / `ws`;
- Custom Query only executes already generated / built queries and never runs arbitrary
  source at runtime, so the output needs neither QuickJS nor extra `.wasm` sandbox
  assets;
- in dev both runtimes mount directly on the Vite dev server middleware and share its HTTP
  port; there is no child process, Unix socket or reverse proxy.

After deploying, run it directly with Bun:

```bash
PORT=3000 VULTRO_DATA_DIR=.vultro bun dist/server/index.js
```

`PORT` / `HOST` / `VULTRO_DATA_DIR` are read at runtime and never bake in the build
machine's paths.

The Worker entry is never written to disk: the plugin injects
`virtual:vultro/entry` through `resolveId` / `load`, with content produced from a static
scan of `convex/` (schema, all function modules, and the component manifest stored in
`node_modules/.vultro/`). `convex/_generated/` therefore keeps the standard Convex layout
(api / dataModel / server / components) without extra `app.ts` / `worker.ts` files.

After a `convex/` file is added or removed, the plugin restarts the dev server once so the
Worker environment re-reads the virtual entry's import list.

The plugin also merges Vultro's runtime routes (`/api/*`, `/_dashboard*`, `/_storage/*`,
`/_http*`, `/_sync/*`, `/health`, the usage / deployment / log stream management
endpoints, and so on) into `worker.assets.run_worker_first` according to
`entryOptions.prefix`. Apps need not write that list by hand in `vultro.config.ts`, and a
request can no longer be blocked by Assets with a 405 because a prefix was missing.

Without a `vultro.config.ts` the plugin works purely from its own `root` / `convexDir`
options.

## Notes

- The plugin only keeps generated files in step with the sources; it does not replace
  `vultro check` (schema, type and compatibility checks still run before committing).
- Changes inside `_generated/` itself are ignored and never trigger recursive generation.
- Generated `.d.ts` changes do not refresh the browser; `api.js` / `server.js` changes
  invalidate Vite's module graph eagerly, and the following refresh is left to Vite /
  `@cloudflare/vite-plugin`.
