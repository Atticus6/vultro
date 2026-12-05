# @vultro/cli

Command-line tooling for Vultro projects: scaffolding, `convex/_generated`
codegen, project checks, dev/build orchestration and an MCP server.

It does **not** depend on any `@concavejs/*` package.

## Install

```bash
bunx @vultro/cli@latest --help
```

Or add it to a project:

```bash
bun add -d @vultro/cli
```

## Create a project

```bash
vultro create my-app
vultro create my-app --template todo --runtime bun --install
vultro create my-app --runtime cloudflare --install
```

- Templates: `minimal` (backend + static landing page + tests) and `todo`
  (React + realtime Todo UI).
- Runtimes: `node` (default), `bun`, `cloudflare`.
- `--install` installs dependencies and runs `vultro codegen`; without it the
  command only writes files.
- Non-empty directories are rejected unless `--force` is passed.

## Add Vultro to an existing project

```bash
vultro init
vultro init --runtime bun
vultro init --runtime cloudflare --no-install
```

`init` preserves existing `convex/` functions, scripts and a user-written
`vite.config.ts`. It adds `vultro.config.ts`, a missing `vite.config.ts`,
starter `convex/` files, package dependencies/scripts, `tsconfig.json` and
`.gitignore` entries.

## Commands

| Command               | Description                                              |
| --------------------- | -------------------------------------------------------- |
| `vultro create [dir]` | Scaffold a new project                                   |
| `vultro init [dir]`   | Add Vultro to an existing project                        |
| `vultro codegen`      | Generate `convex/_generated`                             |
| `vultro check`        | Validate project, schema, generated files and TypeScript |
| `vultro dev`          | Start the Vite dev server and runtime                    |
| `vultro build`        | Build client/server or Cloudflare artifacts              |
| `vultro mcp`          | Expose the running backend as an MCP server              |

## Language

CLI output defaults to **English** and also supports Chinese:

```bash
vultro --lang zh check
VULTRO_LANG=zh vultro dev
vultro --lang en check
```

`--lang` takes precedence over `VULTRO_LANG`. Help text, create/init output,
codegen/check results and MCP tool descriptions all follow the selected
language.

## codegen

```bash
vultro codegen
vultro codegen --static-api
vultro codegen --static-data-model
vultro codegen --typecheck enable
```

Generates:

- `convex/_generated/server.js` / `server.d.ts`
- `convex/_generated/api.js` / `api.d.ts`
- `convex/_generated/dataModel.d.ts`
- `node_modules/.vultro/components.manifest.json`

Generated files are only rewritten when their content changes.

## check

```bash
vultro check
vultro check --json
vultro check --strict
vultro check --fix
vultro check --no-typecheck
```

Checks project layout, function modules, schema tables/indexes, generated file
freshness, compatibility advisories and TypeScript. Exit codes: `0` pass, `1`
failure, `2` usage error.

## dev / build

```bash
vultro dev --port 8787
vultro dev --bun
vultro build --cf
```

Runtime precedence: CLI flag (`--cf` / `--bun` / `--node` / `--cloud`) >
`vultro.config.ts` > `node`. The CLI sets `VULTRO_RUNTIME` and forwards the
rest of the arguments to Vite.

## MCP

```bash
vultro mcp
vultro mcp --writes --allow "messages:*"
```

Exposes a running dev server over stdio for Claude Code / Cursor and other MCP
clients. Read-only by default; `--writes` enables mutations and actions.

## Documentation

- [CLI reference](https://github.com/Atticus6/vultro/blob/main/apps/docs/content/docs/tooling/cli.md)
- [Project README](https://github.com/Atticus6/vultro)
- [中文 README](https://github.com/Atticus6/vultro/blob/main/README.zh-CN.md)
