# vultro Project Conventions

This file contains the conventions for AI / human contributors. **All new or modified code must follow the rules here.**

## Project scope

Vultro is a **Convex-compatible backend runtime** whose core is decoupled from the platform and can run on two platforms:

- Core runtime: `packages/core` (`@vultro/core`) — **platform-agnostic**; contains transactions,
  the query engine, indexes, the sync protocol, the HTTP API and the official
  dashboard compatibility layer;
- Cloudflare adapter: `packages/runtime-cf` (`@vultro/runtime-cf`) — Durable Objects + Worker;
- Bun adapter: `packages/runtime-bun` (`@vultro/runtime-bun`) — `Bun.serve` + `Bun.SQL` (SQLite file);
- Node adapter: `packages/runtime-node` (`@vultro/runtime-node`) — `node:http` + `node:sqlite` + `ws`;
- Test toolkit: `packages/test` (`@vultro/test`);
- CLI: `packages/cli` (`@vultro/cli`, provides `create` / `init` / `codegen` / `check` and other commands);
- Vite plugin: `packages/vite-plugin` (`@vultro/vite-plugin`, automatic codegen when `convex/` changes);
- UI components: `packages/ui` (`@vultro/ui`, shadcn + Tailwind v4);
- File storage interface: `packages/core/src/storage` (`@vultro/core/storage`) —
  the `Storage` interface, metadata persistence and the default `StorageService`;
- File storage backends (one package each): `packages/storage-r2` (Cloudflare R2),
  `packages/storage-local` (Bun / Node local folders), `packages/storage-s3`
  (S3 / MinIO);
- Document store interface: `packages/core/src/docstore.ts` (`@vultro/core/docstore`);
  one backend package each: `packages/docstore-sqlite` / `-d1` / `-postgres` /
  `-mysql`. Each package's main entry is a pure selector (name / runtimes / module /
  exportName) and the `./runtime` subpath registers the real `create()` implementation;
  a mismatched configuration fails loudly at startup / bundle time;
- Shared example app code: `plays/play-shared` (`@vultro/play-shared`) —
  `convex/` business functions, React UI, Convex components, unit tests and Playwright specs;
- Example app (Cloudflare): `plays/play-cloudflare` — shared code + `@vultro/runtime-cf`;
- Example app (Bun): `plays/play-bun` — shared code + `@vultro/runtime-bun`;
- Example app (Node): `plays/play-node` — shared code + `@vultro/runtime-node`;
- Custom Bun server example: `apps/custom` — composes the shared code directly with `Bun.serve`;
- Self-hosted dashboard: `apps/dashboard-self-hosted` — TanStack Router file routes +
  `@vultro/ui` in a pure SPA that connects to any deployment over HTTP / WebSocket;
  it adds no backend and does not bypass the auth of `_system/frontend/*` and `/api/*`;
- Documentation site: `apps/docs` — a **SSG** site built with Vite + React + TanStack Router
  that generates the Chinese docs and landing page; content lives in `content/docs/`,
  navigation in `content/nav.ts`, it does not depend on Fumadocs / Next.js, and the
  build output is a purely static `dist/`.

## Design system

The UI follows the [DESIGN.md](./DESIGN.md) at the repository root (the OpenCode design
system: cream canvas, near-black ink, all-monospace type, 4px radius and 1px hairline
dividers).

- All UI work (layout, colors, typography, spacing, components) follows DESIGN.md;
- Colors / fonts / radii / spacing are used only through the theme variables exported by
  `@vultro/ui/globals.css` (Tailwind utilities or CSS variables); hardcoding hex values,
  px or font names inside components is forbidden;
- Page-level dark surfaces are only used for the single hero / TUI block described in
  DESIGN.md; they are not a dark theme;
- Before finishing a UI change, check it against DESIGN.md: is any non-monospace font,
  a radius larger than 4px, a shadow or a decorative gradient left?

### Layering principles

**`packages/core` must not import any `cloudflare:*` module and must not contain
Durable Object / Worker-specific types.** Platform capabilities can only be injected
through these extension points:

- `SqlExecutor`: synchronous SQL (DO SQLite / `bun:sqlite`);
- `D1DatabaseLike`: asynchronous SQL (D1 / `Bun.SQL`);
- `SyncEngine` + `SyncSocketLike`: WebSocket sync; the platform only provides the handshake and sending;
- `setCommitListener()`: notifies the sync layer after a commit.

When adding a platform capability, prefer extending these interfaces instead of putting
platform code into core.

### External SQL document stores

The Cloudflare runtime only bundles DO SQLite / D1 by default and **no longer bundles a
Hyperdrive binding**. External Postgres / MySQL backends are selected through `docStore`
in `vultro.config.ts`:

```ts
import { pgStore } from "@vultro/docstore-postgres";
export default defineConfig({ cloudflare: { docStore: pgStore() } });
```

Drivers (`pg` / `mysql2`) are only installed in `packages/docstore-postgres` /
`packages/docstore-mysql`, and are injected by the custom Worker entry through
`createRuntime({ postgres: { createClient } })` / `mysql: { createClient }`.
Runtime packages only depend on their own default backends (CF: `docstore-sqlite` + R2;
Bun / Node: `docstore-sqlite` + local folders) and never pull in unrelated drivers or
Node built-in modules.

### Local persistence directory (unified `.vultro/`)

Local development data for all three runtimes lives under `.vultro/` in the app root and
shares the same gitignore / cleanup / backup flow:

- **Cloudflare**: `.vultro/state/v3/{do,d1,r2,kv,...}` — produced by
  `createPlayViteConfig` passing `persistState: { path: ".vultro/state" }` to
  `@cloudflare/vite-plugin` (Miniflare appends the version `v3`); `.wrangler/state`
  is no longer created.
- **Bun / Node**: `.vultro/data.sqlite` + `.vultro/blobs/objects/<id>`.

**The data format is already the same**: every runtime shares core's `_vultro_*` tables
(the columns of `_vultro_documents` / `_vultro_storage_files` etc. are identical) and
the same document JSON encoding; only the physical layout differs — Cloudflare uses
"one sqlite file per DO instance" managed by Miniflare, while Bun / Node use a single
`data.sqlite`. Therefore a DO sqlite file cannot be copied directly for Bun to use.

Cross-runtime migration goes through [`DeploymentSnapshot`](/home/atticus/projects/vultro/packages/core/src/snapshots.ts)
(`format: "vultro-snapshot"`, a version 1 runtime-independent JSON): export from one
runtime and restore it in another; restoring goes through a real transaction + schema
validation. If production needs genuinely "the same data", use external SQL
(D1 / Postgres / MySQL) + R2/S3, see "External SQL document stores" above.

### Hard constraints

1. **Never add any `@concavejs/*` dependency.**
   Runtimes, the test package and example apps must not import `@concavejs/*`.
   If you need to study Concave's behavior, download the npm package and read the
   implementation, but do not add the dependency back.
2. **Keep the Convex API compatible.**
   User `convex/` code should keep using `convex/server`, `convex/values`,
   `convex/_generated/*` and the other official paths; do not rename application code
   for internal implementation reasons.
3. **Core logic lives in `packages/core`, platform code lives in the adapters.**
   Transactions, the query engine, indexes, the sync protocol, the HTTP API and the
   official dashboard compatibility layer belong to core; Durable Object / Worker / RPC
   belong to `packages/runtime-cf`; `Bun.serve` / `Bun.SQL` belong to
   `packages/runtime-bun`; example apps only compose things and hold business functions.
4. **Never commit credentials.**
   `VULTRO_ADMIN_TOKEN`, Cloudflare tokens, `.dev.vars` and `.env*` must not appear in commits.

## Directory layout

```text
packages/core/src       platform-agnostic kernel
├── database.ts         document storage, transaction overlay, indexes, QueryBuilder
├── runtime.ts          function execution, transaction boundaries, ctx injection, execution logs
├── sync-engine.ts      WebSocket sync engine (shared by CF / Bun)
├── http.ts             Convex HTTP API + dashboard routes
├── storage.ts          ctx.storage file storage
├── scheduler.ts        ctx.scheduler scheduled jobs
├── scheduler-driver.ts platform driver interface for scheduled jobs (DO alarm / setTimeout)
├── crons.ts            convex/crons.ts periodic jobs
├── system.ts           _system/frontend/* compatibility layer for the official dashboard
├── components.ts       Convex components composition and table namespaces
├── snapshots.ts        Deployment snapshot export / restore
└── ...                 the remaining core modules

packages/core/src/storage file storage interface (ctx.storage)
├── storage.ts            Storage interface + StorageService + SQLite metadata
├── d1-persistence.ts     D1 / async SQL metadata persistence
├── factory.ts            StorageContext / StorageFactory / backend selector
└── blob-store.ts         BlobStore interface

packages/storage-r2/src        R2 backend (Cloudflare)
packages/storage-local/src     local folder backend (Bun / Node)
packages/storage-s3/src        S3 / MinIO backend (Bun)
packages/core/src/docstore.ts  document store backend interface (name + runtimes + create)
packages/docstore-sqlite/src   SQLite DocumentStore implementation + selector
packages/docstore-d1/src       D1 cached / sharded implementation + selector
packages/docstore-postgres/src Postgres adapter and implementation + selector
packages/docstore-mysql/src    MySQL adapter and implementation + selector

packages/runtime-cf/src Cloudflare adapter
├── durable-objects.ts  VultroDO / VultroSyncDO (thin adapters over SyncEngine)
├── worker.ts           Worker routing
├── define.ts           defineWorker composition entry
├── config.ts           defineConfig for vultro.config.ts (binding injection + generated entry)
├── rpc.ts              RPC entrypoint factory
└── isolated.ts         isolated UDF execution

packages/runtime-bun/src Bun adapter
├── runtime.ts           createBunRuntime (Bun.SQL + SyncEngine)
├── handler.ts           createBunHandler (API + WebSocket handler)
├── scheduler.ts         in-process setTimeout scheduler driver (reused by Node)
└── sql.ts               Bun.SQL → D1DatabaseLike adapter

packages/test
├── src/index.ts   createTestBackend and other test APIs
└── test/*.test.ts tests for the test package itself

packages/cli
├── src/index.ts   vultro command entry (create / init / codegen / check / dev / build)
├── src/codegen.ts generates convex/_generated/
├── src/check.ts   project, schema, generated file and compatibility checks
└── test/*.test.ts CLI tests (temporary project directories)

packages/vite-plugin
├── src/index.ts   Vite plugin (dev watcher / generate before build)
├── src/codegen.ts runs vultro codegen in a child process
├── src/watch.ts   file filtering + debounced serial scheduling
└── test/*.test.ts filtering, scheduling and plugin integration tests

packages/ui
├── src/components shadcn components (Button etc.)
├── src/lib        cn / utility functions
├── src/hooks      hooks
└── src/styles     Tailwind v4 + shadcn theme variables

packages/core/test/*.test.ts core unit tests
plays/play-shared/
├── convex/*.ts         shared business functions / schema / components
├── convex/_generated/* generated by `bun run codegen`, do not edit by hand
├── src/*.tsx           shared React frontend
├── test/*.test.ts      unit tests for the shared business functions
├── e2e/*.e2e.ts        Playwright specs shared by all runtimes
├── scripts/e2e.ts      official Convex client E2E
└── src/vite-config.ts  Vite config factory shared by all apps
plays/play-cloudflare/  Cloudflare runtime app (vultro.config.ts + Vite)
plays/play-bun/         Bun runtime app
plays/play-node/        Node runtime app
apps/custom/            custom Bun.serve example (reuses play-shared)
apps/dashboard-self-hosted/
├── src/routes/*.tsx       TanStack Router file routes (routeTree.gen.ts is generated automatically)
├── src/lib/deployment.tsx sign-in / Convex client / system UDF subscriptions
├── src/lib/api.ts         HTTP calls for /api/usage, logs, schema and usage limits
├── src/components/        layout, sign-in, tables, confirm dialogs, etc.
├── test/*.test.ts         pure function tests for URL / schema parsing / formatting
└── vite.config.ts         router plugin + React + Tailwind (static SPA build)
apps/docs/
├── content/nav.ts          sections / groups / page order (single source of navigation)
├── content/snippets.ts     landing page code samples
├── content/docs/           Chinese Markdown docs (overview / core / CF / Bun / Node / tooling)
├── scripts/content.ts      Markdown → HTML / TOC / search index
├── scripts/prerender.ts    walks the routes to generate dist/**/index.html and 404.html
├── scripts/preview.ts      local static preview server
├── src/components/         layout, sidebar, search, theme, article body
├── src/pages/              landing page / doc page / 404
├── src/router.tsx          TanStack Router route tree
├── src/entry-client.tsx    client entry
├── src/entry-server.tsx    SSR render entry (called by prerender)
├── src/generated/docs.json generated at build time, do not edit by hand
└── vite.config.ts          React + Tailwind + content generation plugin
```

## Code comments and commit messages (English)

**All new or modified code comments must be written in English, and commit messages must
also be in English.**

- Existing Chinese comments are not translated across the whole repository by unrelated
  changes; but when you touch a piece of code, translate the Chinese comments above it
  into English as well.
- Every exported function, component, hook, type and constant needs a JSDoc-style block
  comment explaining "what it is / what problem it solves / why it is designed this way";
  do not just repeat the name.
- Non-obvious places — critical business logic, transaction boundaries, auth checks,
  concurrency / rollback, protocol versions, index maintenance, schema changes — must
  explain the reason and background in English right next to the code.
- Comments explain "why", not mechanically restate the code; complex algorithms or
  protocols must be explained step by step.
- Environment variables, config options and deploy scripts must document their purpose,
  where the value comes from and the blast radius of a change.
- Update the related comments when you change logic; never leave stale or misleading
  descriptions behind.
- Temporary debug code (`console.log` etc.) must be deleted as soon as it is no longer
  needed and never left behind as comments.

## CLI i18n and README languages

- All user-visible CLI text goes through `localize("English", "中文")` in
  `packages/cli/src/i18n.ts` and defaults to English; `--lang en|zh` or `VULTRO_LANG`
  switches it. Do not concatenate Chinese-only messages directly.
- Update the English and Chinese help text in `packages/cli/src/help.ts` when adding or
  changing a command.
- The root README only maintains two languages: `README.md` (English, default) and
  `README.zh-CN.md` (Chinese), linked to each other; do not add other language versions.

## Testing conventions (bun:test)

Use `bun:test` everywhere; **do not introduce vitest / jest / @concavejs/test**.

### Where tests live

- Core: `packages/core/test/*.test.ts`
- Test package: `packages/test/test/*.test.ts`
- CLI: `packages/cli/test/*.test.ts`
- Business functions / frontend helpers: `plays/play-shared/test/*.test.ts` (when needed)
- Pure functions of the self-hosted dashboard: `apps/dashboard-self-hosted/test/*.test.ts`

### Backend tests must use `@vultro/test`

`@vultro/test` provides an in-memory test backend similar to `@concavejs/test` that runs
the real `Runtime` / transactions / query engine without starting a server.

> `packages/core/test/helpers.ts` is a low-level test helper inside core for testing
> DocumentStore / Transaction / QueryBuilder directly; tests for business functions
> (query, mutation, action under `convex/`) consistently use `@vultro/test`.

```ts
import { describe, expect, test } from "bun:test";
import { createTestBackend } from "@vultro/test";
import { api } from "../convex/_generated/api";
import * as messages from "../convex/messages";
import schema from "../convex/schema";

describe("messages", () => {
  test("send and list", async () => {
    const t = createTestBackend({
      modules: { "messages.ts": messages, "schema.ts": schema },
      // You can also pass the schema explicitly: schema
    });
    try {
      await t.mutation(api.messages.send, { body: "hi" });
      expect(await t.query(api.messages.list)).toHaveLength(1);
    } finally {
      await t.close();
    }
  });
});
```

Main APIs:

- `t.query(ref, args?)` / `t.mutation(ref, args?)` / `t.action(ref, args?)`
  - accept an `api.messages.send` reference or a `"messages:send"` string;
  - the test caller is trusted and may call internal functions directly.
- `t.run(async (ctx) => ...)`
  - runs inside a real write transaction; a normal return commits, a throw rolls back
    the whole transaction.
- `t.withIdentity({ subject, email, ... })`
  - returns a view of the same backend with a different identity;
  - `ctx.auth.getUserIdentity()` returns it, with the default issuer
    `https://vultro-test.example`.
- `t.close()`
  - closes the in-memory database; it must be called at the end of every test.
- `t.runtime` / `t.db`
  - for advanced debugging; normal tests should prefer the public APIs above.

### Coverage requirements

Every piece of business logic must cover at least:

1. the happy path;
2. empty / boundary input;
3. not signed in / no permission (where applicable);
4. argument validation failures;
5. error branches and transaction rollback.

Critical CRUD, permissions, indexes, pagination, internal functions, concurrency limits
and dashboard writes must have tests. When fixing a bug, add a test that reproduces it
first, then fix the code.

### Postgres integration tests

`packages/runtime-node` and `packages/runtime-bun` each have a set of real Postgres tests
that connect to Neon Postgres with `pg`. The tests are skipped by default; provide a
connection string explicitly:

```bash
VULTRO_TEST_POSTGRES_URL='postgresql://...' bun run test:postgres
```

The connection string is only read from the environment; **never put it in code, `.env`
or commit history**. Each test creates its own schema and runs `DROP SCHEMA ... CASCADE`
afterwards, so it never pollutes `public`. Remote Neon has high latency, so the unit test
timeout is 120s.

### MySQL / TiDB integration tests

`packages/runtime-node` and `packages/runtime-bun` each have a set of real MySQL tests.
Node has no built-in SQL client, so the tests connect with `mysql2`; since Bun 1.4 the
built-in `SQL` connects to MySQL / TiDB natively and `mysql2` is not needed. The tests are
skipped by default; provide a connection string explicitly:

```bash
VULTRO_TEST_MYSQL_URL='mysql://...' bun run test:mysql
```

The connection string is only read from the environment; **never put it in code, `.env`
or commit history**. `pg` / `mysql2` exist only as dependencies of
`packages/docstore-postgres` / `packages/docstore-mysql`; core keeps only the
`PostgresClientLike` / `MysqlClientLike` abstract interfaces and depends on no driver.
Each test creates its own database and runs `DROP DATABASE` afterwards, so it never
pollutes the default database in the connection string. Remote TiDB has high latency,
so the unit test timeout is 120s.

### End-to-end tests

Each of the three runtime apps starts on its own, and the official Convex client script
runs from the shared package:

```bash
# Cloudflare
cd plays/play-cloudflare && bun run dev
VULTRO_URL=http://localhost:8787 bun ../play-shared/scripts/e2e.ts

# Bun
cd plays/play-bun && bun run dev
VULTRO_URL=http://localhost:8788 bun ../play-shared/scripts/e2e.ts

# Node
cd plays/play-node && bun run dev
VULTRO_URL=http://localhost:8789 bun ../play-shared/scripts/e2e.ts
```

The Playwright page tests are run serially by Turbo across every play app (Cloudflare /
custom 8787, Bun 8788, Node 8789, Cloud 8790):

```bash
bun run test:playwright:cloudflare
bun run test:playwright:bun
bun run test:playwright:node
bun run test:playwright:cloud
bun run test:playwright:custom-cloudflare
# or run them all at once
bun run test:playwright
```

E2E covers query / mutation / action, live subscriptions, error shapes, internal isolation
and Todo CRUD. When the change touches the frontend, also exercise the page in a real
browser (add, toggle, delete, filter, etc.).

The GitHub Actions `e2e` job automatically runs the client scripts above in a
cloudflare / bun / node matrix (without any external database), complementing the page
tests in the `playwright` job.

## Code formatting

Formatting is done everywhere with Bun's built-in `bun fmt` (identical output to Prettier,
no dependencies needed).

**Every package has its own `bunfig.toml`** because their styles differ:

| Package | `printWidth` | Notes |
| --- | --- | --- |
| `packages/core` | 90 | |
| `packages/cli` | 88 | |
| `packages/test` | 100 | |
| `packages/ui` | 80 + `semi = false` | shadcn style: no semicolons, 4-space CSS |
| `plays/play-*` / `apps/custom` | 90 | `vultro.config.ts` / `tsconfig.json` keep tabs |
| `plays/play-shared` | 90 | `convex/_generated/**` is not formatted |
| `apps/dashboard-self-hosted` | 90 | `src/routeTree.gen.ts` is generated by TanStack Router and not formatted |

Key point: **`bunfig.toml` is resolved from the current working directory at runtime, not
from the directory of the file being formatted.** So only `cd`-ing into a package
directory before running `bun fmt` picks up that package's config; running `bun fmt` from
the repository root ignores all package configs. That is why everything goes through the
single Turborepo entry point.

```bash
bun run format        # //#format:root formats the root files first, then runs bun fmt in every package
bun run format:check  # used by CI, same order, check only, no writes
```

`plays/play-shared/convex/_generated/**` is a codegen artifact excluded through
`ignorePatterns`; do not format it by hand.

## Dependency version management (catalog)

Third-party dependency versions shared by several packages live in the `catalog` of the
root [package.json](/Users/atticus/projects/vultro/package.json), and packages only write
`"catalog:"`:

```json
{
  "catalog": {
    "react": "^19.3.1",
    "vite": "^8.4.1",
    "convex": "^1.51.0"
  }
}
```

Inside a package:

```json
{
  "dependencies": {
    "react": "catalog:"
  }
}
```

Conventions:

- Only dependencies used by **two or more** packages go into `catalog`; single-package
  dependencies keep an explicit version.
- `workspace:*` is an in-repo package reference and does not go into `catalog`.
- `peerDependencies` express a compatibility range (for example `vite: "^7.0.0 || ^8.0.0"`);
  do not change them to `catalog:`.
- Adding a shared dependency: add it to the root `catalog` first, then change the package
  versions to `"catalog:"`, and finally run `bun install`.
- Upgrading a shared dependency: only change the root `catalog` and run `bun install`; do
  not bump versions package by package.
- `bun.lock` must be committed; CI uses `bun install --frozen-lockfile`.

## Turborepo orchestration

Batch commands at the root are all delegated to Turbo (`turbo.json` is the single source
of the task graph):

| Root command | Turbo task | Notes |
| --- | --- | --- |
| `bun run content` | `content` | generates `apps/docs/src/generated/docs.json` |
| `bun run codegen` | `codegen` | defined only for `@vultro/play-shared`, so several apps cannot write the same generated files concurrently |
| `bun run check:backend` | `check:backend` | depends on `codegen` |
| `bun run typecheck` | `typecheck` | depends on `^typecheck` / `^codegen` / the package's own `codegen` |
| `bun run test` | `test` | same as above; `bun test` is the native test command and does not go through the task graph |
| `bun run build` | `build` | every package with a `build` script; artifacts are written to the Turbo cache |
| `bun run test:playwright` | `test:playwright` | runs every play app serially, `cache: false` |
| `bun run test:postgres` | `test:postgres` | requires `VULTRO_TEST_POSTGRES_URL` |
| `bun run test:mysql` | `test:mysql` | requires `VULTRO_TEST_MYSQL_URL` |
| `bun run format` | `format` + `//#format:root` | formats the root files first, then formats each package with its own config |
| `bun run format:check` | `format:check` + `//#format:check:root` | check only, no writes |

Conventions:

1. **Root scripts only delegate**: a new batch command in the root `package.json` is
   written as `turbo run <task> ...`; do not run `bun check` / `bun test` / `tsc` directly
   in root scripts. Run a single package with `turbo run <task> --filter=<package>`.
2. **Register a new task in three places at once**:
   - declare `dependsOn` / `outputs` / `cache` / `env` in `turbo.json`'s `tasks`;
   - add a script with the same name to the `package.json` of every package that must run it;
   - add a `turbo run <task>` (or `--filter`) entry to the root `package.json`.
3. **codegen has exactly one owner**: `codegen` / `check:backend` are defined only for
   `@vultro/play-shared`. Play apps no longer run `vultro codegen` themselves, so 5 apps
   do not write the same files concurrently; `typecheck` / `test` / `build` wait for it
   through `^codegen` and their own `codegen`.
4. **Cache policy**: codegen is not cached (`components.manifest.json` contains absolute
   paths from the local machine, which break when restored on another machine); format /
   browser tests / real database tests are also not cached (`cache: false`); pure unit
   tests, typecheck and build can be cached. Environment variables a task needs belong in
   its `env` / `passThroughEnv`; Turbo is strict by default. Root-level tasks are
   registered as `//#task`, e.g. `//#format:root`.
5. **Artifact directories**: build `outputs` are maintained centrally in `turbo.json`
   (`dist/**`, `dist-server/**`, `.output/**`); update them when adding an artifact
   directory, otherwise cache hits will be missing files.
6. **CI commands match the local ones**: CI uses `bun run typecheck` / `bun run test` /
   `bun run build` (or the matching Turbo filter); do not call the underlying tools
   directly and bypass the task graph.

### Remote cache (Vercel)

This repository uses the Vercel Remote Cache:

- Locally: `bunx turbo login` + `bunx turbo link`, or use the already written
  `.turbo/config.json` (team info) and `~/.turbo/config.json` (login token). `.turbo/` is
  in `.gitignore`; do not commit it.
- CI: GitHub Actions needs the `TURBO_TOKEN` secret (Vercel Access Token) and the
  `TURBO_TEAM` variable (team slug, e.g. `atticus6s-projects`); the top-level `env` of
  `.github/workflows/ci.yml` already injects both values.
- Tasks with `cache: false` (Playwright / E2E / real database / format) are not uploaded;
  all other tasks read and write the remote cache automatically. Use
  `bunx turbo run <task> --force` once to populate it, and it is then reused across local
  machines and CI.
- Changing a task's `outputs` / `inputs` / `env` in `turbo.json` changes the cache key;
  update it when adding an artifact directory, otherwise remote restores may be missing
  files.

## Verification workflow after changes

Every change must be verified by running the following in order; it only counts as done
when everything passes:

1. **Codegen**: if you changed `convex/schema.ts`, the `convex/*` functions or the CLI:
   ```bash
   bun run codegen
   ```
   The generated `plays/play-shared/convex/_generated/*` must be committed together; do
   not edit it by hand.
   If you changed `apps/docs/content/` or `content/nav.ts`, also run:
   ```bash
   bun run content
   ```
   The generated `apps/docs/src/generated/docs.json` must be committed together.
2. **Backend check**: `bun run check:backend`
3. **Typecheck**: `bun run typecheck`
   (Turbo runs `bun check` in every package; Cloudflare binding types are generated into
   `.cloudflare/types` by the Vite plugin during dev / build and do not affect the
   in-package `bun check`).
   Single package: `bunx turbo run typecheck --filter=<package>`.
4. **Unit tests**: `bun run test` (packages run in parallel; `bun test` only runs the
   native tests and does not go through the task graph).
5. **Formatting**: if you changed source, run `bun run format` and make sure
   `bun run format:check` passes before committing.
6. **Build**: if you changed the frontend / Worker composition / config:
   ```bash
   bun run build   # all apps / Workers / docs; or turbo run build --filter=<package>
   ```
7. **E2E**: if you changed HTTP / WebSocket / function execution / the official dashboard
   compatibility layer:
   ```bash
   # Cloudflare (local dev allows the system endpoints automatically, no .dev.vars needed)
   cd plays/play-cloudflare && bun run dev
   VULTRO_URL=http://localhost:8787 bun ../play-shared/scripts/e2e.ts

   # Bun
   cd plays/play-bun && bun run dev
   VULTRO_URL=http://localhost:8788 bun ../play-shared/scripts/e2e.ts

   # Node
   cd plays/play-node && bun run dev
   VULTRO_URL=http://localhost:8789 bun ../play-shared/scripts/e2e.ts
   ```

The order must not be changed. If any step fails, fix it first and then rerun the whole
flow from the failing step.

## Versioning and npm publishing

Versions are managed uniformly by [`bumpp`](https://www.npmjs.com/package/bumpp):

```bash
bun run release:patch   # 0.1.0 -> 0.1.1
bun run release:minor   # 0.1.0 -> 0.2.0
bun run release:major   # 0.1.0 -> 1.0.0
```

`bump.config.ts` enables `recursive` and `all`: the `version` of the root and every
workspace is bumped together, `execute` runs `bun install --lockfile-only` to update
`bun.lock`, and `all: true` makes the release commit include the lockfile; it then commits
`chore: release vX.Y.Z`, creates the matching tag and pushes it.

The tag (`v*`) triggers `.github/workflows/release.yml`:

1. test job: `bun install --frozen-lockfile` → typecheck → test → build;
2. publish job: verifies that the tag matches the `packages/*` versions, then runs
   `bun run release:publish`.

The publish artifacts of `packages/*` must be JavaScript; you cannot publish `src/*.ts`
directly:

- Every package's `build` script calls `scripts/build-package.ts`: Vite (Rolldown) uses
  `preserveModules` to transpile `src/` into `dist/*.js` with the same directory
  structure, keeping every bare module external; then `tsc --emitDeclarationOnly`
  generates the `.d.ts` files, and `scripts/fix-dts.ts` rewrites the `.ts` relative
  imports in the declarations to `.js`.
- `scripts/publish.ts` builds `.release/<package name>/`, which contains only `dist/`,
  the README and a rewritten `package.json` (`exports` / `bin` point into `dist`, and
  `workspace:*` / `catalog:` are resolved to concrete versions), then runs `bun publish`
  in dependency order. Versions that already exist in the registry are skipped so a
  failed run can be resumed.
- Inspect the publish contents locally: `bun run release:publish:dry` (only builds, packs
  and dry-runs, no upload).

Before publishing, configure the GitHub repository:

- secret `NPM_TOKEN`: an npm Granular Access Token or Automation Token with publish
  rights for the `@vultro` scope;
- optional `TURBO_TOKEN` secret / `TURBO_TEAM` variable: reuse the remote cache.

`packages/*` are npm packages; `apps/*` and `plays/*` stay `private: true`. `.release/` is
a temporary publishing directory and is already excluded in `.gitignore`.

## Official dashboard compatibility

Vultro does not ship its own dashboard pages; the only dashboard is the official Convex
one at <https://dashboard-embedded.convex.dev/>, which connects to Vultro through the
`_system/frontend/*` system UDFs and `/api/shapes2`, `/api/json_schemas`,
`/api/app_metrics/*`, `/api/usage` and `/api/check_admin_key`.

- System UDFs and system endpoints are only open to localhost by default; non-localhost
  requests must set `VULTRO_ADMIN_TOKEN` and send `Authorization: Convex <token>`;
- Write operations of the system UDFs (`addDocument` / `patchDocumentsFields` /
  `replaceDocument` / `deleteDocuments` / `clearTablePage`) must `await` `ctx.db.*`,
  otherwise an async D1 transaction reports success while the data did not change;
- Dashboard table edits must go through real transactions and schema validation; they
  must not bypass the core write path;
- Admin tokens and identity tokens must never be written to logs or long-term persistent
  storage;
- After changing the compatibility layer, smoke test it in a real browser: open the
  official dashboard, connect a local deployment, browse / edit data and run functions.

## Commit conventions

- Commit messages use English in the format `<type>: <summary>` with a clear type prefix:
  `feat:` / `fix:` / `docs:` / `test:` / `refactor:`;
  for example `feat: deploy dashboard to Cloudflare Workers`;
- Make sure `bun run test` and `bun run typecheck` pass before committing;
- Do not commit `node_modules`, `.cloudflare`, `.wrangler`, `.dev.vars` or build artifacts;
- One commit focuses on one topic; do not mix unrelated formatting into a feature commit.

## Prohibited

- Do not introduce `@concavejs/*`;
- Do not delete or bypass the transactions, schema validation or system UDF auth of
  `packages/core`;
- Do not base business auth for `ctx.auth.getUserIdentity()` on an unverified JWT;
- Do not leave token-less system UDFs / official dashboard compatibility endpoints open
  in production by default;
- Do not depend on the real network, a real Cloudflare account or external services in tests.