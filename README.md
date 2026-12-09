# vultro

[![CI](https://github.com/Atticus6/vultro/actions/workflows/ci.yml/badge.svg)](https://github.com/Atticus6/vultro/actions/workflows/ci.yml)

**English** | [简体中文](./README.zh-CN.md)

Vultro is an experimental **Convex-compatible backend runtime** with a
platform-agnostic core. The same `convex/` functions, schema and Convex client
code can run on Cloudflare Durable Objects, Bun, or Node.js.

- Keep `convex/server`, `convex/values`, `convex/react` and
  `convex/_generated/*` imports unchanged.
- Bring your own runtime: Cloudflare Workers, Bun, Node.js, or a custom server.
- Choose storage backends independently: SQLite / D1 / Postgres / MySQL for
  documents, R2 / S3 / local folders for files.
- No `@concavejs/*` dependencies.

## Quick start

Requires [Bun](https://bun.sh) 1.4+ (Node.js 22.5+ for the `node` runtime).

Create a new project:

```bash
bunx @vultro/cli@latest create my-app --template todo --runtime node --install
cd my-app
bun run dev
```

Other runtimes and templates:

```bash
# Bun runtime
bunx @vultro/cli@latest create my-app --runtime bun --install

# Cloudflare Workers / Durable Objects
bunx @vultro/cli@latest create my-app --runtime cloudflare --install

# Backend-only minimal template
bunx @vultro/cli@latest create my-app --template minimal --install
```

Add Vultro to an existing Convex / Vite project without overwriting existing
`convex/` functions:

```bash
bunx @vultro/cli@latest init --runtime node
```

`init` adds `vultro.config.ts`, a `vite.config.ts` when missing, starter
`convex/` files when the project has none, package dependencies/scripts,
`tsconfig.json` when missing, and `.gitignore` entries.

## CLI

| Command | Description |
| --- | --- |
| `vultro create [dir]` | Scaffold a new project (`minimal` or `todo`) |
| `vultro init [dir]` | Add Vultro to an existing project |
| `vultro codegen` | Generate `convex/_generated` types |
| `vultro check` | Validate schema, generated files, advisories and TypeScript |
| `vultro dev` | Start the Vite dev server and the selected runtime |
| `vultro build` | Build client/server or Cloudflare Worker artifacts |
| `vultro mcp` | Expose the running backend as an MCP server |
| `vultro rules` | Write agent files (AGENTS.md, `.mcp.json`, Claude skill, Cursor rule) |

CLI output is internationalized:

- Default language: **English**
- Chinese: `vultro --lang zh ...` or `VULTRO_LANG=zh`
- English explicitly: `vultro --lang en ...` or `VULTRO_LANG=en`

```bash
vultro --lang zh create my-app --install
VULTRO_LANG=zh vultro check
```

## Packages

| Package | Purpose |
| --- | --- |
| [`@vultro/core`](./packages/core) | Platform-agnostic runtime: transactions, queries, indexes, sync, HTTP API, dashboard compatibility |
| [`@vultro/runtime-cf`](./packages/runtime-cf) | Cloudflare Workers + Durable Objects adapter |
| [`@vultro/runtime-bun`](./packages/runtime-bun) | `Bun.serve` + `Bun.SQL` adapter |
| [`@vultro/runtime-node`](./packages/runtime-node) | `node:http` + `node:sqlite` + `ws` adapter |
| [`@vultro/runtime-cloud`](./packages/runtime-cloud) | Self-hosted cloud runtime on `workerd` |
| [`@vultro/cli`](./packages/cli) | Project scaffolding, codegen, checks, dev/build, MCP |
| [`@vultro/vite-plugin`](./packages/vite-plugin) | Vite integration, automatic codegen and runtime dev proxy |
| [`@vultro/devtools`](./packages/devtools) | In-app DevTools overlay for live queries, mutations, logs and performance |
| [`@vultro/test`](./packages/test) | In-memory `bun:test` backend harness |
| [`@vultro/ui`](./packages/ui) | shadcn + Tailwind v4 components |
| [`@vultro/storage-r2`](./packages/storage-r2) | R2 file storage |
| [`@vultro/storage-s3`](./packages/storage-s3) | S3 / MinIO file storage |
| [`@vultro/storage-local`](./packages/storage-local) | Local folder file storage |
| [`@vultro/docstore-sqlite`](./packages/docstore-sqlite) | SQLite document store |
| [`@vultro/docstore-d1`](./packages/docstore-d1) | D1 document store |
| [`@vultro/docstore-postgres`](./packages/docstore-postgres) | Postgres document store |
| [`@vultro/docstore-mysql`](./packages/docstore-mysql) | MySQL / TiDB document store |

## Runtime features

- Convex-style document database with transactions, schema validation, indexes,
  search indexes and vector indexes.
- Real-time WebSocket sync compatible with `convex/react` and the official
  Convex client.
- `ctx.db`, `ctx.storage`, `ctx.scheduler`, `ctx.auth` and HTTP actions.
- `convex/crons.ts` periodic jobs, with a platform driver: Durable Object alarm
  on Cloudflare, `setTimeout` on Bun/Node.
- Convex components with isolated table / storage / scheduler namespaces,
  including nested `parent.child` components.
- Deployment snapshots (create / download / restore / import) and document
  history.
- Compatibility layer for the official embedded Convex dashboard
  (`_system/frontend/*`, `/api/shapes2`, `/api/app_metrics/*`, `/api/usage`).
- Self-hosted dashboard in [`apps/dashboard-self-hosted`](./apps/dashboard-self-hosted).

## Repository development

```bash
bun install
```

Run an example app:

```bash
cd plays/play-cloudflare && bun run dev   # http://localhost:8787
cd plays/play-bun && bun run dev          # http://localhost:8788
cd plays/play-node && bun run dev         # http://localhost:8789
```

Run the full validation suite:

```bash
bun run codegen
bun run check:backend
bun run typecheck
bun run test
bun run build
```

Batch tasks are orchestrated by Turbo (`turbo.json`); use
`bunx turbo run <task> --filter=<package>` for a single package. Shared
dependency versions live in the root `catalog`, and packages reference them as
`"catalog:"`.

Release a new version:

```bash
bun run release:patch   # or release:minor / release:major
```

`bumpp` updates versions, commits, tags and pushes. The tag triggers the
[Release workflow](./.github/workflows/release.yml), which tests, builds the
packages with Vite (JS) + `tsc` (`.d.ts`), stages `.release/` and publishes
`packages/*` to npm. Configure an `NPM_TOKEN` repository secret first.

## Documentation

- [Core architecture](./packages/core/README.md)
- [Vite plugin](./packages/vite-plugin/README.md)
- [DevTools overlay](./packages/devtools/README.md)

