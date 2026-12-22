# Vultro CLI

[简体中文](README.zh-CN.md)

The `vultro` command scaffolds apps, generates Convex bindings, runs and builds standalone backends, and connects a development backend to MCP. Invoke the published CLI with `bunx --package @vultro/cli vultro`. Use Node.js 22.22.0 or later for Node.js workflows with the current Nitro dependency.

## Create or integrate an app

After installing dependencies in the Vultro workspace, run from its root:

```bash
bun run vultro create plays/my-app --runtime bun --workspace --no-install
bun install
cd plays/my-app
bun run dev
```

`create` generates a Vite + Nitro chat app with realtime text and image messages (PNG, JPEG, GIF, and WebP, up to 5 MB each). The app mounts its backend at `/convex`. Target `node` (default), `bun`, or `cloudflare`; the last option uses Miniflare locally.

In a terminal, missing options are prompted interactively. Non-interactive runs use defaults and skip installation unless you pass `--install`, which also runs codegen. `--force` allows generated files to be overwritten in a nonempty directory. The CLI writes version ranges by default. Pass `--workspace` to use `workspace:*` and `catalog:` within this repository. Use `--json` for structured output.

For an existing project, follow the [quick start](../../README.md#add-vultro-to-an-existing-project-with-vultro-init) to run `init` and install the published CLI. Use `--workspace` when working inside this repository. It registers the module in an existing Nitro configuration, or adds `dev:vultro` and `build:vultro` scripts for a standalone backend. `init --runtime bun|node|cloudflare` selects the standalone target. Run `bunx --package @vultro/cli vultro rules [directory]` to update just the Vultro section of `AGENTS.md` and the `vultro-dev` and `vultro-functions` skills.

## Generate bindings

Run `bunx --package @vultro/cli vultro codegen [directory]` to generate `convex/_generated/` after changes to schemas, functions, or component configuration. `--typecheck try` (default) reports type errors without blocking generation, `enable` fails on errors, and `disable` skips the check.

## Run a standalone backend

```bash
bunx --package @vultro/cli vultro dev --bun
# Other targets:
bunx --package @vultro/cli vultro dev --node
bunx --package @vultro/cli vultro dev --cloudflare
```

The default address is `http://127.0.0.1:3100`; use `--host` and `--port` to change it. Bun and Node.js use `.vultro/data/convex.sqlite` by default and support `--no-persist` to use memory instead. Cloudflare runs locally through Miniflare with Durable Object SQLite and R2 state under `.wrangler/state/v3`. Use `--no-codegen` to skip automatic generation. The standalone backend mounts at `/` unless `VULTRO_PREFIX` or `CONVEX_PREFIX` is set. To embed it in an existing server, see the [Nitro guide](../nitro/README.md).

## Build and start

```bash
bunx --package @vultro/cli vultro build --runtime node
bunx --package @vultro/cli vultro start --port 3100
```

| Target       | Output in `.vultro/build/`                 | Launch                                          |
| ------------ | ------------------------------------------ | ----------------------------------------------- |
| `node`       | `index.mjs`                                | `vultro start` with Node.js available           |
| `bun`        | `index.js`                                 | `vultro start` with Bun available               |
| `cloudflare` | `server/index.mjs`, `server/wrangler.json` | Deploy using the generated Worker configuration |

All targets write `meta.json`. `start` reads it and supports Bun and Node.js builds. You can use `--out-dir`, `--no-minify`, `--no-sourcemap`, `--no-codegen`, and `--json` with `build`.

| Environment variables                          | Purpose                                                     |
| ---------------------------------------------- | ----------------------------------------------------------- |
| `VULTRO_HOST` / `HOST`, `VULTRO_PORT` / `PORT` | Standalone listener; defaults to `127.0.0.1:3100`           |
| `VULTRO_PREFIX` / `CONVEX_PREFIX`              | Mount prefix; can also be set when building                 |
| `VULTRO_DB_PATH` / `CONVEX_SQLITE_PATH`        | Local SQLite path; defaults to `.vultro/data/convex.sqlite` |
| `VULTRO_STORAGE_DIR` / `CONVEX_STORAGE_DIR`    | Local file directory; defaults to `<dbPath>.files`          |
| `VULTRO_ADMIN_TOKEN` / `CONVEX_ADMIN_TOKEN`    | Admin key for management endpoints                          |
| `VULTRO_URL` / `CONVEX_URL`                    | Public base URL used by the runtime                         |

For production management requests, configure an admin key and send `Authorization: Convex <token>`.

## MCP

Start `vultro dev` or a Nitro app using the Vultro module. Then configure your MCP client to launch `bunx --package @vultro/cli vultro mcp` from the project directory. The MCP server speaks stdio and forwards calls to the backend over HTTP.

```json
{
  "mcpServers": {
    "vultro": {
      "command": "bunx",
      "args": ["--package", "@vultro/cli", "vultro", "mcp"]
    }
  }
}
```

The address is selected from `--url` (include the mount prefix), `--port` (localhost without a prefix), a live and ready `.vultro/agent/status.json`, or `VULTRO_URL`, in that order. Set `VULTRO_ADMIN_TOKEN` in the MCP client's environment if the backend requires it.

| Tool                                  | Purpose                                                                |
| ------------------------------------- | ---------------------------------------------------------------------- |
| `status`                              | Test backend reachability and confirm the URL                          |
| `run_query`                           | Run a query with `name`, optional `args`, and optional `componentPath` |
| `list_tables`, `table_data`, `schema` | Inspect table names, paginated documents, and schemas                  |
| `function_spec`                       | Inspect function names, visibility, and availability                   |
| `logs`, `scheduled_functions`         | Inspect execution logs, scheduled jobs, and cron tasks                 |
| `run_mutation`, `run_action`          | Run writes after enabling `--writes` or `VULTRO_MCP_ALLOW_WRITES=1`    |

Internal functions require `--allow-internal`. Use a comma-separated `--allow` list to restrict callable functions, for example `--allow "todos:*,messages:list"`. Tools return JSON text with `ok`; errors also set `isError`. When connecting fails, use `status` to confirm the target URL. Use `function_spec` to confirm names before calling functions.

Run `bunx --package @vultro/cli vultro help` for command names and `bunx --package @vultro/cli vultro version` for the installed CLI version.
