# @vultro/core

A **Convex-compatible backend runtime** that runs on Cloudflare Durable Objects.

- User functions are written exactly like Convex: `query` / `mutation` / `action` + `ctx.db`;
- The official `convex` client connects directly: HTTP API + WebSocket live subscriptions;
- Supports `ctx.storage` file storage and `ctx.scheduler` scheduled jobs (runAfter / runAt / cancel);
- Compatible with the `_system/frontend/*` system UDFs that the official Convex self-hosted dashboard relies on;
- The entire core lives in this package;
- **Depends on no `@concavejs/*` package** (only reuses the official `convex/values` validators and wire format).

## Architecture

```text
┌──────────────────────────────┐
│  Browser / Convex client     │
│  ConvexHttpClient / Client   │
└──────────────┬───────────────┘
               │  HTTP /api/query|mutation|action
               │  WebSocket /api/<version>/sync
┌──────────────▼───────────────┐
│  Worker                      │
│  API      -> VultroDO        │
│  sync     -> VultroSyncDO    │
└───────┬───────────────┬──────┘
┌───────▼──────────┐ ┌───▼──────────────┐
│  VultroDO        │ │  VultroSyncDO    │
│  transactions    │ │  WebSocket subs  │
│  function exec   │◄─┤  sync Transition │
│  system UDFs     │ └──────────────────┘
└───────┬──────────┘
        │
┌───────▼────────────────────────┐
│  Durable Object SQLite         │
│  transaction cache /           │
│  _vultro_documents             │
└───────────────┬────────────────┘
                │  async write-through / cold-start restore
     ┌──────────────▼────────────┐   ┌────────────────────┐
     │  D1 deployment           │   │  R2 file contents  │
     │  snapshot                │   │  objects/<id>      │
     │  _vultro_deployment      │   │                    │
     └──────────────────────────┘   └────────────────────┘
```

### Why two DOs?

- `VultroDO` is the **only writer**. Every mutation runs serially inside it and is persisted with
  its commit timestamp, which makes it the equivalent of Convex's transaction engine: atomic
  commits and a monotonic version number.
- `VultroSyncDO` only maintains WebSocket connections, the query set of each connection and the
  sync version. After a commit, `VultroDO` asks it to re-run subscriptions, so long-lived
  connection state never mixes with transaction state.
- Both DOs use `idFromName("global")`. This is a single-tenant play app today; to support multiple
  tenants, derive the instance name from the deployment / tenant.

## Layout

```text
packages/core/src
├── id-codec.ts        Convex-compatible document IDs
├── values.ts          Convex value encoding / ordering / argument validation / error serialization
├── schema.ts          reads the result of defineSchema/defineTable
├── sql.ts             minimal SQL abstraction over DO SQLite and the test environment
├── d1.ts              D1 deployment snapshot persistence (write-through + cold-start restore)
├── database.ts        document store, transaction overlay, indexes, QueryBuilder
├── functions.ts       query / mutation / action builders
├── registry.ts        function path registration + api/internal proxies
├── runtime.ts         function execution, transaction boundaries, ctx injection, execution logs
├── sync-protocol.ts   Convex sync protocol types and u64 encoding
├── sync-topology.ts   SyncDO shard selection / shard naming / version fan-out helpers
├── http.ts            Convex HTTP API + official dashboard system UDF routes
├── scheduler.ts       ctx.scheduler job storage and state transitions
├── crons.ts           convex/crons.ts periodic jobs and next-run computation
├── components.ts      Convex components (isolated schema/table/function namespaces)
├── snapshots.ts       deployment snapshot export / restore (documents + files)
├── durable-objects.ts VultroDO / VultroSyncDO
├── worker.ts          Worker routing and the static asset fallback page
└── index.ts           public exports
```

The file storage (`ctx.storage`) interface and the default `StorageService` live in
`packages/core/src/storage` (`@vultro/core/storage`); the R2 / local folder / S3 backends live in
`@vultro/storage-r2` / `@vultro/storage-local` / `@vultro/storage-s3`. Each backend declares a
`name` and the `runtimes` it supports, and a mismatch fails loudly at startup / bundle time.

## Official Convex dashboard compatibility

Vultro ships no dashboard pages of its own; the only dashboard is the official Convex self-hosted
one at <https://dashboard-embedded.convex.dev/>. Vultro implements the `_system/frontend/*` system
UDFs it depends on (internal, admin requests only) plus the accompanying system endpoints:

- `modules:listForAllComponents`, `getSchemas`, `getTableMapping`, `indexes`
- `paginatedTableDocuments`, `getById`, `listById`, `addDocument`,
  `patchDocumentsFields`, `replaceDocument`, `deleteDocuments`, `clearTablePage`
- `paginatedScheduledJobs`, `scheduler.getArgs`, `listCronJobs`, `listCronJobRuns`
- `paginatedDeploymentEvents` (document change history mapped to add/update/delete_documents)
- `/api/shapes2` (the generated schema behind the Data / Schema pages) and
  `/api/json_schemas?byComponent=true` (component table structures for the Settings / integration pages)
- `/api/app_metrics/stream_function_logs` (the execution log stream, including structured
  `logLines`, `usageStats`, arguments and returned byte counts) and the basic app_metrics endpoints
- `/api/usage` (call counts / errors / durations / documents read and written) and
  `/api/check_admin_key` (the official dashboard's admin key check)
- `/list_usage_limits`, `/create_usage_limit`, `/update_usage_limit/:id`,
  `/delete_usage_limit/:id`, `/get_current_usage` (self-hosted usage limits persistence plus
  aggregation of current usage from the execution logs; a `disable` limit blocks
  mutations/actions)
- Execution logs are persisted to `_vultro_execution_logs` (SQLite / D1, keeping the latest 500
  rows per namespace); after a DO restart, Project Usage, Logs and the current usage of usage
  limits are not reset
- `backendState`, `deploymentState`, `getVersion`, `components:list`
- `fileStorageV2.numFiles` / `fileMetadata` / `getFile` / `generateUploadUrl` / `deleteFile(s)`

System UDF writes (`addDocument` / `patchDocumentsFields` / `replaceDocument` /
`deleteDocuments` / `clearTablePage`) go through the same transactions and schema validation as
mutations, and notify WebSocket subscribers. Access control is described under "Security" below.

## Security

- **System UDFs / official dashboard endpoints**: open to localhost only by default; non-localhost
  requests must set `VULTRO_ADMIN_TOKEN` and send `Authorization: Convex <token>`. Regular clients
  can only call public functions.
- **JWT**: once `VULTRO_AUTH_JWKS_URI` (or `VULTRO_AUTH_DOMAIN`) and the optional
  `VULTRO_AUTH_ISSUER` / `VULTRO_AUTH_AUDIENCE` are set, HTTP and WebSocket verify
  `Authorization: Bearer <jwt>`, and `ctx.auth.getUserIdentity()` returns the verified identity.

## Convex components

Components are registered explicitly at runtime today (no CLI build-time analysis required):

```ts
const runtime = createRuntime({
  schema,
  modules: { messages },
  components: {
    counter: {
      schema: counterSchema,
      modules: { counter: counterFunctions },
    },
  },
});
```

- Inside SQLite a component table maps to `<component>/<table>` (`parent/child/table` when
  nested), isolated from same-named app tables;
- Component functions still write `ctx.db.query("items")`;
- HTTP / WebSocket requests reach them by carrying `componentPath: "counter"`;
- System UDFs from the official dashboard switch to the component Runtime when they carry
  `componentId`: the Data / Schema / Files / Schedules / Logs pages can all browse and edit per
  component;
- Components and the app share the transaction lock, the commit version and sync notifications, so
  subscriptions refresh live.

Components now have their own `ctx.storage` / `ctx.scheduler` namespaces:

- files, upload tokens, scheduled jobs and crons are isolated per component;
- the Files page of the official dashboard can show component files by component id;
- the scheduled job list shows the component field, so the official Schedules page can filter by
  component;
- component jobs are executed by the DO alarm inside the component Runtime;
- deployment snapshots include every component's files and scheduled job data.

`vultro codegen` statically parses `defineApp()` / `app.use(component, { name })` in
`convex/convex.config.ts` and writes the component manifest to
`node_modules/.vultro/components.manifest.json`; the Worker only has to pass the generated
`components` to `createRuntime()` instead of registering components by hand:

```ts
// The Vite entry generates components from the manifest; a custom entry uses:
import { loadComponentsFromManifest } from "@vultro/runtime-bun";

const components = await loadComponentsFromManifest("./convex");
const runtime = createRuntime({ schema, modules, components });
```

A component can mount further components and the CLI resolves them recursively into `parent.child`:

```ts
// components/counter/convex.config.ts
import { defineComponent } from "convex/server";
import notes from "./components/notes/convex.config";

const counter = defineComponent("counter");
counter.use(notes);
export default counter;
```

The manifest records component paths and module locations, and the Vite entry (or a custom entry)
builds the nested `components: { notes: { ... } }` registration object. At runtime:

- `componentPath: "counter.notes"` calls a child component function;
- child tables are physically named `counter/notes/<table>`;
- storage / scheduler / cron namespaces are `counter.notes`;
- both the component picker and `componentId` of the official dashboard use `counter.notes`;
- deployment snapshots store and restore them under the `counter.notes` key.

### Storage backends (SQLite / R2 / D1)

Vultro runs on Durable Object SQLite with zero configuration by default; on Cloudflare you can add
two optional bindings:

```ts
// apps/play/cloudflare.config.ts
env: {
  VULTRO_R2: bindings.r2({ name: "vultro-play-storage" }),
  VULTRO_D1: bindings.d1({ name: "vultro-play" }),
}
```

- **R2**: `ctx.storage` contents are written to the R2 object `objects/<storageId>` (components use
  `<component>/objects/<storageId>`), while SQLite keeps the metadata and a base64 copy for
  snapshots / fallback when R2 is unavailable; reads prefer R2.
- **D1 (direct mode)**: with `VULTRO_DOCSTORE=d1`, documents, scheduler, cron, file metadata and
  deployment snapshots all use D1:
  - `_vultro_documents`: documents;
  - `_vultro_scheduled_jobs`: scheduled jobs;
  - `_vultro_crons`: periodic jobs;
  - `_vultro_storage_files` / `_vultro_storage_uploads`: file metadata;
  - `_vultro_snapshots`: deployment snapshots (`runtime.snapshots`).
    User queries / mutations run on the fully asynchronous `D1AsyncTransaction` +
    `D1AsyncQueryBuilder`, awaiting D1 scans / batched writes directly; the table / document /
    history reads of the official dashboard system UDFs also use the async methods such as
    `scanTableAsync` and `listHistoryAsync`, so D1 direct mode no longer depends on a document
    mirror to return data. `flushBackends()` makes sure everything is persisted before the response
    goes out; after a restart everything is restored from D1. DO SQLite remains only the platform
    shell of a Cloudflare Durable Object, and D1 direct mode no longer reads or writes business
    tables inside it.
- **D1 (snapshot mode, default)**: without `VULTRO_DOCSTORE`, every commit writes a full deployment
  snapshot through to `_vultro_deployment_state` in the background, and a cold start restores it
  when the local store is empty.

Local `cf dev` starts the R2 / D1 emulators automatically, so no real Cloudflare account is needed;
when deploying, replace `bindings.d1({ name })` with the real database name / id.

### Project Settings / Usage / Custom Domains

The self-hosted build maps the Convex Cloud project page capabilities onto the deployment's own
storage, and the official dashboard's system UDFs read that data:

- `_vultro_project_settings`: project / team / deployment name and created / updated times,
  backing `_system/frontend/projectSettings`;
- `_vultro_custom_domains`: custom domains, TXT verification token, pending/active state and the
  DNS target, backing `_system/frontend/customDomains`;
- usage comes from the persisted execution logs plus `_vultro_usage_limits` and is shared with the
  official Usage Limits page; a Durable Object restart reloads it instead of resetting the daily /
  monthly usage.

The self-hosted settings page of the official dashboard disables the Project Settings / Project
Usage / Custom Domains entries (existing behavior of the official UI), but the `_system/frontend`
queries already return real persisted data. Convex Cloud team billing, real invoices, cloud backups
and project-level integrations remain explicitly out of scope for self-hosted runtime-cf parity.

Custom domain verification / binding and Cloudflare usage statistics are provided by
`runtime.project` (`ProjectService`) and need the following optional environment variables; without
them those capabilities are unavailable:

```text
VULTRO_CLOUDFLARE_API_TOKEN          # Zone.DNS Read + Workers Custom Domains Edit
VULTRO_CLOUDFLARE_ACCOUNT_ID
VULTRO_CLOUDFLARE_ZONE_ID            # optional; the zone is looked up from the domain when unset
VULTRO_CLOUDFLARE_WORKER_NAME        # optional; inferred from the deployment URL by default
VULTRO_CLOUDFLARE_D1_DATABASE_ID     # optional; databaseIoGb (rows read + written)
VULTRO_CLOUDFLARE_AI_GATEWAY_ID      # optional; aiGatewayRequests + aiGatewayCostDollars
VULTRO_CLOUDFLARE_API_BASE           # optional; for a proxy / local mock
```

These bindings are declared with `bindings.secret()` in `apps/play/cloudflare.config.ts`: local
development writes `apps/play/.dev.vars` (already ignored by `.gitignore`), and production injects
them with `cf secret put <NAME>` / `wrangler secret put <NAME>`. **Never put a token in
`cloudflare.config.ts` or any committed file.**

Optional cloud team / billing configuration (used by `runtime.project.fetchCloudAccount()` to read
the user's own cloud billing JSON; without it the local team / project information is returned):

```text
VULTRO_CLOUD_TEAM_NAME
VULTRO_CLOUD_PROJECT_NAME
VULTRO_CLOUD_BILLING_URL
VULTRO_CLOUD_BILLING_TOKEN
```

### SyncDO sharding / multi-region topology

The sync layer is a single `global` SyncDO by default; set `VULTRO_SYNC_SHARDS` (play defaults to 4) to shard it horizontally:

```ts
sync: {
  shards: 4;
} // or set VULTRO_SYNC_SHARDS in cloudflare.config.ts
```

- shard 0 keeps the instance name `global`, shards 1..N use `sync-1`...`sync-N`;
- the Worker prefers `?shard=N` / `x-vultro-sync-shard`, then `?region=` / `x-vultro-sync-region` /
  `request.cf.continent` for region affinity, and finally an FNV-1a consistent hash over the client
  IP / User-Agent;
- `VULTRO_SYNC_REGIONS=enam,weur,apac,eeur` pins shards to the matching Cloudflare Durable Object
  `locationHint`; play also enables the Worker `placement: { mode: "smart" }`;
- after every commit `VultroDO` fans the same `version` out to all shards, so connections on
  different shards / regions advance to the same commit version;
- `VultroDO.syncShardsStatus()` returns the shard count and each shard's `latestVersion`, connection
  count and `region`, for ops / health checks;
- `GET /_sync/health?shard=N` health-checks one specific shard.

## Usage

```ts
// convex/schema.ts
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  messages: defineTable({ body: v.string() }).index("by_body", ["body"]),
});
```

```ts
// convex/messages.ts
import { mutation, query } from "./_generated/server";
import { v } from "convex/values";

export const send = mutation({
  args: { body: v.string() },
  handler: async (ctx, args) => ctx.db.insert("messages", { body: args.body }),
});

export const list = query({
  args: {},
  handler: async (ctx) => ctx.db.query("messages").order("desc").take(50),
});
```

```ts
// src/index.ts
import { createRuntime } from "@vultro/core";
import schema from "../convex/schema";
import * as messages from "../convex/messages";

const runtime = createRuntime({ schema, modules: { messages } });

export const VultroDO = runtime.VultroDO;
export const VultroSyncDO = runtime.VultroSyncDO;
export default runtime.worker;
```

Durable Object bindings (`cf` config):

```ts
exports: {
  VultroDO: exports.durableObject({ storage: "sqlite" }),
  VultroSyncDO: exports.durableObject({ storage: "sqlite" }),
},
env: {
  VULTRO_DO: bindings.durableObject({ worker: "play", exportName: "VultroDO" }),
  VULTRO_SYNC_DO: bindings.durableObject({ worker: "play", exportName: "VultroSyncDO" }),
},
```

## Compatibility

| Capability                                                                              | Status | Notes                                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `query` / `mutation` / `action`                                                         | ✅     | Same function descriptors and execution context as Convex                                                                                                                                                                                                    |
| `internalQuery` / `internalMutation` / `internalAction`                                 | ✅     | Public HTTP / WS rejects internal functions                                                                                                                                                                                                                  |
| `ctx.db.get` / `query` / `insert` / `patch` / `replace` / `delete`                      | ✅     | Supports both the old and new `get/patch/...` call signatures                                                                                                                                                                                                |
| `withIndex` / `order` / `filter` / `take` / `collect` / `first` / `unique` / `paginate` | ✅     | Composite indexes, range conditions, pagination cursors                                                                                                                                                                                                      |
| `ctx.runQuery` / `ctx.runMutation`                                                      | ✅     | Shared transaction inside a mutation; separate transactions inside an action                                                                                                                                                                                 |
| Convex HTTP API                                                                         | ✅     | The official `ConvexHttpClient` works as-is                                                                                                                                                                                                                  |
| `convex/react`                                                                          | ✅     | `useQuery` / `useMutation` / `ConvexProvider` / optimistic updates                                                                                                                                                                                           |
| WebSocket live sync                                                                     | ✅     | Subscriptions, mutations and actions of the official `ConvexClient` / `ConvexReactClient`; configurable SyncDO sharding                                                                                                                                      |
| Multi-region sync topology                                                              | ✅     | `VULTRO_SYNC_SHARDS` / `sync.shards` sets the shard count; clients route by IP consistent hash or `?shard=`; the commit version fans out to every shard                                                                                                      |
| global-auto SyncCoordinator                                                             | ✅     | `VultroSyncCoordinatorDO` aggregates connection counts and writes the `VULTRO_SYNC_SHARD_MAP` KV; the Worker prefers the KV map                                                                                                                              |
| Function logs / usage                                                                   | ✅     | Captures `console.log/info/warn/error/debug` into persisted execution logs and `/api/app_metrics/stream_function_logs`; `/api/usage` aggregates call counts, errors, durations and documents read / written, and they survive a DO restart                   |
| Official dashboard compatibility                                                        | ✅     | Covers Data / Functions / Schema / Files / Schedules / History / Logs; component data routes by `componentId`; the Logs page shows structured log lines and usageStats; includes `/api/shapes2`, `stream_function_logs` and `/api/usage`                     |
| Component system                                                                        | ✅     | `convex.config.ts` auto-discovery plus generated component manifest / entry registration; isolated table / storage / scheduler namespaces, shared transactions and version numbers                                                                           |
| Deployment snapshots / rollback                                                         | ✅     | `runtime.snapshots` exports/restores the app, components and file storage; real transactions + schema validation; both the D1 write-through and the cold-start restore build on it                                                                           |
| `ctx.auth.getUserIdentity`                                                              | ✅     | JWKS verification (RS/ES/EdDSA) with exp/nbf/iss/aud checks; Bearer JWT over both HTTP and WebSocket                                                                                                                                                         |
| `ctx.scheduler`                                                                         | ✅     | `runAfter` / `runAt` / `cancel` + DO alarm; supports the interval / hourly / daily / weekly / monthly / cron expressions of `convex/crons.ts`                                                                                                                |
| `ctx.storage`                                                                           | ✅     | store/get/getUrl/getMetadata/delete/generateUploadUrl; DO SQLite by default, and with R2 configured the content is dual-written to R2 and read from it first (25MB per file)                                                                                 |
| D1 persistence                                                                          | ✅     | With `VULTRO_DOCSTORE=d1`, query/mutation run on fully async D1 transactions and QueryBuilder; documents / scheduler / cron / storage metadata / snapshots all live in D1; the default snapshot mode keeps the write-through                                 |
| Sharded D1 docstore                                                                     | ✅     | `VULTRO_DOCSTORE=sharded` + `VULTRO_D1_0..N`; documents shard by ID hash, and scan/search/vector merge across shards; mutations spanning shards are not atomic                                                                                               |
| Postgres docstore                                                                       | ✅     | Provided by `@vultro/docstore-postgres`; the app injects a `pg` client; tested with pg-mem persistence                                                                                                                                                       |
| MySQL docstore                                                                          | ✅     | Provided by `@vultro/docstore-mysql`; MySQL dialect translation plus persistence tests against a fake MySQL client                                                                                                                                           |
| `defineWorker` composition API                                                          | ✅     | DO / RPC / worker / manifest / requiredBindings / wrangler / checkWrangler                                                                                                                                                                                   |
| Worker RPC entrypoints                                                                  | ✅     | `UdfExecutorRpc` / `DataService` / `SyncTransportRpc`                                                                                                                                                                                                        |
| isolated UDF execution                                                                  | ✅     | `createIsolatedUdfExecutor` + `DATA_SERVICE` for remote documents / storage / scheduler; the document path is verified with a real service binding                                                                                                           |
| `httpRouter` / `httpAction`                                                             | ✅     | `convex/http.ts` routes + GET/POST/...; reachable as `/_http<path>` in a single Worker                                                                                                                                                                       |
| `withSearchIndex` / `search`                                                            | ✅     | Parses `searchIndex()`; both the sync and D1 QueryBuilders support token prefix matching + filterFields equality filtering + pagination; the persisted inverted index is maintained with document writes, and `searchQueryGb` meters the bytes actually read |
| `vectorIndex` / `ctx.vectorSearch`                                                      | ✅     | Schema parsing, ActionCtx queries, filter, top-k; a local persisted vector table + cosine similarity                                                                                                                                                         |
| Vectorize external backend                                                              | ✅     | Worker binding + HTTP adapter; a real 32-dimension index upsert/query is verified                                                                                                                                                                            |

> Security note: the sync protocol's `handleAuthenticate` only confirms the identity version
> according to the Convex sync protocol and **does not verify the JWT signature**. A production
> deployment must wire up JWKS verification before trusting any identity data.

## Design trade-offs

- **Serialized writes**: `VultroDO` runs every database task under one async mutex. A Durable Object
  is single-threaded, but `await` inside user functions lets transactions interleave; serializing
  trades a little throughput for simple, reliable transaction semantics, with no OCC retries on a
  single DO.
- **Subscriptions re-run in full**: after a commit, `VultroSyncDO` re-executes every query of every
  connection and pushes the results to the clients. It is simple and semantically correct;
  incremental refreshes based on read sets or document-level invalidation can come later.
- **Single instance**: both `VultroDO` and `VultroSyncDO` use `idFromName("global")`. This is the
  trade-off of a single-tenant play app; a multi-tenant deployment should derive instance names per
  deployment and consider SyncDO sharding.
- **No historical snapshots**: `/api/query_at_ts` currently ignores the timestamp and always reads
  the latest commit.
- **Execution logs in two layers**: memory keeps the latest 500 entries of the current Durable
  Object instance, and they are also persisted per namespace to `_vultro_execution_logs` (again the
  latest 500), so the Logs / Usage pages of the official dashboard still have data after an instance
  restart.

## Tests

```bash
# Run from the repository root: 72 bun:test cases across core, the test package and the play business functions
bun test
bun run typecheck

# Only the core tests
cd packages/core && bun test
```

End to end (the play dev server must be running first):

```bash
cd apps/play
cf dev --port 8787
bun scripts/e2e.ts
```

The e2e script uses the official `convex` client to verify HTTP + WebSocket, actions, internal
isolation, argument validation and Todo CRUD.

## Guaranteeing zero concavejs dependencies

```bash
# 1. No import anywhere in the sources
grep -rn "from \"@concavejs\|from '@concavejs" packages apps \
  --include='*.ts' --include='*.js' | grep -v node_modules
# no output

# 2. Neither the dependency list nor the lockfile
grep -rn '"@concavejs' packages apps --include='package.json' | grep -v node_modules
# no output
grep -c "@concavejs" bun.lock
# 0
```

## Capability comparison with `@concavejs/runtime-cf`

The full public API diff, the record of real Cloudflare verification and the unimplemented items are
in [`docs/runtime-cf-parity.md`](../../docs/runtime-cf-parity.md).
