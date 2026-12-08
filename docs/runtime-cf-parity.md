# `@concavejs/runtime-cf` capability parity

This file compares the public exports and README of the npm package
`@concavejs/runtime-cf@0.0.1-alpha.21`, and records Vultro's current
implementation status, verification evidence and explicitly out-of-scope items.

> Conclusion first: Vultro is not an API clone of `runtime-cf`, but a
> Convex-compatible runtime. Query / mutation / action, transactions, schema,
> indexes, components, cron, scheduler, storage, JWT auth, live sync, the
> dashboard and search/vector indexes are already available; the Postgres /
> MySQL adapters of `runtime-cf` have moved to standalone docstore packages,
> and real connections are not verified yet.

## Status legend

| Marker | Meaning |
| --- | --- |
| ✅ | Implemented, with tests or real-run evidence |
| ⚠️ | Partially implemented, or with explicit limitations |
| ❌ | Not implemented |
| 🔒 | Implemented but requires the user's Cloudflare credentials to verify / use |

## 1. Public API / composition

`runtime-cf`'s public entry points include:

- `defineConcave` / `createConcaveWorker` / `createConcaveDO` / `createSyncDO`
- `createConcaveDataServiceRpc` / `createUdfExecutorRpc` / `createSyncTransportRpc`
- `doSqlite` / `d1` / `hyperdrive` / `r2` / `vectorize` / `docstoreBlobs`
- `createDocumentSearchStore` / `createDocumentVectorStore` / `createVectorizeStore`
- `requiredBindings` / `wrangler()` / `checkWrangler()`
- dynamic sync topology and `SyncCoordinatorDO`

| Capability | Vultro status | Evidence / notes |
| --- | --- | --- |
| Worker + Durable Object composition | ✅ | [`durable-objects.ts`](../packages/core/src/durable-objects.ts), [`components.ts`](../packages/core/src/components.ts) |
| `createRuntime` / `createHttpApi` factories | ✅ | the app's main entry can be generated automatically by `defineConfig` in `vultro.config.ts` (`convex/_generated/worker.ts`) |
| `defineConcave` composition API | ✅ | Vultro's counterpart is `defineWorker`, which returns DO / RPC / worker / manifest / requiredBindings / wrangler / checkWrangler |
| `requiredBindings` / `checkWrangler` | ❌ | `vultro check` validates the project / schema / codegen and does not diff Wrangler bindings |
| `UdfExecutorRpc` | ✅ | Worker RPC entrypoint that forwards query/mutation/action to the RuntimeDO |
| `ConcaveDataService` RPC | ✅ | Vultro's counterpart is `DataService`; it lets isolated UDFs / service bindings read and write data |
| `SyncTransportRpc` | ✅ | Worker RPC entrypoint that notifies / broadcasts to the SyncDO shards |
| isolated UDF execution | ✅ | standalone `UdfExecutorRpc` + `DATA_SERVICE` (called `CONCAVE_SERVICE` on their side) for remote documents / storage / scheduler; the document path was verified with real service bindings |
| Worker Loader managed mode | ❌ | `runtime-cf` itself only uses it for managed cloud; not applicable to self-hosting |

## 2. Storage capabilities

| Capability | Vultro status | Evidence / notes |
| --- | --- | --- |
| DO SQLite docstore | ✅ | `DocumentStore`; the default mode |
| D1 docstore | ✅ | `D1CachedDocumentStore` / `D1AsyncTransaction`; play defaults to DO SQLite and only uses it when `cloudflare.docstore: "d1"` is set explicitly |
| R2 blobstore | ✅ | `StorageService` + R2 contents / D1 metadata; verified by E2E and snapshot restore |
| DO SQLite / D1 file contents | ✅ | writes to SQLite / D1 when R2 is not configured |
| docstore blobstore (same transaction as documents) | ⚠️ | file metadata and the content path are implemented, but there is no `docstoreBlobs()` composition API like the one in `runtime-cf` |
| Postgres docstore | ✅ | `@vultro/docstore-postgres`: async client + SQL adapter (? → $n, BIGSERIAL, ON CONFLICT); pg-mem persistence / restart tests |
| MySQL docstore | ✅ | `@vultro/docstore-mysql`: MySQL dialect translation + fake MySQL client persistence tests; a real MySQL connection is not verified |
| sharded docstore | ✅ | multiple D1 shards routed by hashing the document ID; scan/search/vector merged across shards; cross-shard mutations are not atomic (documented) |
| document search store | ✅ | `searchIndex()` / `withSearchIndex` / `search()` + persisted inverted index tables (docs / tokens / filters), maintained in both SQLite and D1 |
| document vector store | ✅ | `vectorIndex()` + `ctx.vectorSearch` + persisted vector table; local cosine similarity |
| Vectorize external backend | ✅ | Worker binding + HTTP adapter; real 32-dimensional index upsert/query verified |
| deployment snapshot / restore | ✅ | full export and restore of app / components / storage |

## 3. Function execution and data model

| Capability | Vultro status | Evidence / notes |
| --- | --- | --- |
| query / mutation / action | ✅ | `Runtime.runQuery/runMutation/runAction`; official Convex client E2E |
| transactions and rollback | ✅ | `Transaction` overlay + SQLite transaction; a failure leaves no side effects |
| schema validation | ✅ | `validateDocument`; runs before every write |
| indexes `withIndex` / sorting / pagination | ✅ | `QueryBuilder` / `D1AsyncQueryBuilder` |
| full-text search `withSearchIndex` | ✅ | both the sync and the D1 query builder support token prefix matching, filterFields equality filtering and pagination; the inverted index tables are maintained as documents are written |
| vector index | ❌ | not implemented |
| component namespaces | ✅ | table names `parent/child/table`; separate storage / scheduler / cron |
| HTTP actions | ✅ | `convex/http.ts` + `/_http/*` |
| JWT `ctx.auth` | ✅ | JWKS signature verification; more complete than the "Convex Auth unverified" note in the `runtime-cf` README |
| `ctx.scheduler` | ✅ | runAfter / runAt / cancel + DO alarm |
| `convex/crons.ts` | ✅ | interval / hourly / daily / weekly / monthly / cron |

## 4. Sync topology

| Capability | Vultro status | Evidence / notes |
| --- | --- | --- |
| single SyncDO | ✅ | `global` by default |
| static multiple shards | ✅ | `VULTRO_SYNC_SHARDS`, version fan-out after commit |
| regional affinity | ✅ | `VULTRO_SYNC_REGIONS` + DO locationHint |
| `global-auto` dynamic scale out / in | ✅ | `VultroSyncCoordinatorDO` + `VULTRO_SYNC_SHARD_MAP` KV; scales out by connection count, persisted in KV |
| countryMap / regionMap | ✅ | verified with a real multi-region Worker + KV shard map: HK -> weur, AS -> apac |
| client routing by hashed IP | ✅ | SyncDO routing |

## 5. Cloudflare-specific capabilities (extra in Vultro)

`runtime-cf`'s public API does not include usage billing, a backend dashboard or custom
domain pages; Vultro implements these additionally for Convex self-hosted dashboard
compatibility.

| Capability | Vultro status | Evidence / notes |
| --- | --- | --- |
| Workers requests / errors / subrequests | ✅ verified on a real account | GraphQL `workersInvocationsAdaptive` |
| D1 rows read / written | ✅ verified on a real account | GraphQL `d1AnalyticsAdaptiveGroups` |
| Zone egress bytes | ✅ verified on a real account | GraphQL `httpRequestsAdaptiveGroups` |
| AI Gateway requests | ✅ verified on a real account | `count` (the real schema has no `sum.requests`) |
| AI Gateway cost (USD) | ✅ verified on a real account | `sum { cost }`, estimated by Cloudflare per token |
| Cloudflare billing API | 🔒 403 | the account's Billing Read token still returns an Authentication error; account-level billing permission is required |
| custom billing endpoint | ⚠️ mock verification only | `VULTRO_CLOUD_BILLING_URL` / `VULTRO_CLOUD_BILLING_TOKEN` |
| custom domain TXT verification | ✅ verified on a real account | real DNS TXT + Workers Custom Domains |
| custom domain attach / detach | ✅ verified on a real account | created `runtime-cf-verify.<zone>`, attached it to a real Worker and then deleted it |
| usage limits | ✅ | persisted in D1 / SQLite, still effective after a DO restart |
| execution logs / Project Usage persistence | ✅ | `_vultro_execution_logs`, restored after a restart |
| compute GB-hours | ⚠️ local estimate | 128MB × duration; not a Cloudflare billing unit |
| searchQueryGb | ⚠️ local metering | writes the bytes actually read for the searchField into `usageStats.textIndexQueryBytes`; not a Cloudflare billing unit |

## 6. Real Cloudflare verification record

Performed with the Cloudflare account already signed in on this machine and a temporary
scoped token:

- Workers requests: 9670 (30 days)
- D1 rows: 2913 (30 days)
- Zone egress: 0.21414331160485744 GB (30 days)
- AI Gateway requests: 49 (30 days)
- AI Gateway cost: 0.027951535509586335 USD (30 days)

Real multi-region routing verification:

```text
Worker: vultro-routing-verify
KV: sync-shard-map:global
regions: enam / weur / apac
countryMap: {"HK":"weur"}
regionMap: {"AS":"apac"}

GET /_sync/health
{"ok":true,"shard":1,"region":"weur"}

GET /_sync/health?region=apac
{"ok":true,"shard":2,"region":"apac"}

GET /_sync/health?shard=0
{"ok":true,"shard":0,"region":"enam"}
```

The Worker and the KV namespace were deleted after verification.

Real isolated UDF verification:

```text
Worker: vultro-isolated-verify
Bindings:
  UDF_WORKER      -> UdfExecutorRpc
  DATA_SERVICE -> DataService

GET /test:
{
  "added": {"status":"success","value":"078kg...","version":1796162829644},
  "listed": {"status":"success","value":[
    {"_id":"078kg...","text":"isolated real binding"}
  ]},
  "via":"UDF_WORKER -> DATA_SERVICE -> RuntimeDO"
}
```

Real verification of isolated storage / scheduler:

```text
GET /storage:
{
  "stored": {"status":"success","value":"e4f80d10..."},
  "read": {"status":"success","value":"isolated storage"}
}

GET /schedule:
{
  "scheduled": {"status":"success","value":"s_2eced5cb..."},
  "listed": {"status":"success","value":[
    {"text":"isolated real binding"},
    {"text":"scheduled iso"}
  ]}
}
```

The logs confirm the call chain:

```text
DataService.storageStore -> UdfExecutorRpc.mutation
DataService.storageGetMetadata / storageGet -> UdfExecutorRpc.query
DataService.schedulerRunAt -> UdfExecutorRpc.mutation
POST https://sync.internal/notify -> scheduled job execution
```

The temporary Worker was deleted after verification.

Real custom domain flow:

```text
1. runtime.project.addDomain()                    -> pending
2. create the _vultro-verification.<domain> TXT record in the real zone
3. runtime.project.verifyDomain(domain)
4. GET  /accounts/:id/workers/domains             -> hostname attached successfully
5. DELETE workers/domains/:id + DELETE TXT        -> cleanup done
```

Verification result:

```text
add true pending token-issued true
txt 200 true
verify 200 true active
workers-domains 200 {"hostname":"runtime-cf-verify.vultro.app","service":"vultro","zone_name":"vultro.app","idPresent":true}
cleanup-worker-domain 204
cleanup-txt 200 true
cleanup-local 200
```

The real Project Usage page also shows:

```text
Cloudflare requests 9670
Cloudflare errors 0
Subrequests 2880
databaseIoGb 2913 rows (cloudflare)
dataEgressGb 0.21414331160485744 GB (cloudflare)
aiGatewayCostDollars 0.02795153550958633 USD (cloudflare)
aiGatewayRequests 49 requests (cloudflare)
```

## 7. Known gaps and priority

1. **Cloudflare billing API**: the Billing Read token of the current real account still
   returns 403; account-level billing permission or a user-provided billing endpoint is needed.
2. **isolated UDF scheduler / storage deployment limits**: already verified through
   `DATA_SERVICE` in a real deployment; they rely on the storage / scheduler services of the
   main Runtime, and the isolated worker does not persist directly.
3. **Real MySQL verification**: the adapter is complete and tested with a fake MySQL client;
   it has not connected to a real MySQL server yet.
4. **dynamic sync**: the `global-auto` Coordinator + KV + countryMap / regionMap are implemented.

## 8. Real Postgres / MySQL connection path

The MySQL adapter uses `mysql2/promise` or any client implementing `MysqlClientLike`.
The client is created and injected by the application itself:

```ts
import { createPool } from "mysql2/promise";
import { createRuntime } from "@vultro/core";

const runtime = createRuntime({
  schema,
  modules,
  mysql: {
    createClient: (env) =>
      createPool({ uri: env.MYSQL_URL }),
  },
});
```

Wrangler no longer generates a Hyperdrive binding; external Postgres / MySQL is selected
by the `docStore` package in the config, and the connection string is only read from the
application env / secrets.

Current status:

- dialect translation, store CRUD, search/vector, history and Runtime restart have been
  verified with a fake MySQL client;
- re-verification is needed once a usable MySQL / Postgres origin is available.

## 9. How to reproduce the real verification

```bash
# 1. start locally
cd apps/play && bun run dev

# 2. write apps/play/.dev.vars (gitignored)
VULTRO_CLOUDFLARE_API_TOKEN=...
VULTRO_CLOUDFLARE_ACCOUNT_ID=...
VULTRO_CLOUDFLARE_ZONE_ID=...
VULTRO_CLOUDFLARE_D1_DATABASE_ID=...
VULTRO_CLOUDFLARE_AI_GATEWAY_ID=default
VULTRO_CLOUDFLARE_WORKER_NAME=...

# 3. optional: real Vectorize
VULTRO_VECTORIZE_INDEX_NAME=your-32d-index
VULTRO_VECTORIZE_API_TOKEN=...
VULTRO_VECTORIZE_ACCOUNT_ID=...
VULTRO_VECTORIZE_NAMESPACE=vultro
# in production use the real Worker binding:
# VULTRO_VECTORIZE_USE_BINDING=true

# 4. verify usage (call runtime.project.cloudUsage() in code)
# or open the official dashboard Project Usage page
# http://127.0.0.1:6792/settings/project-usage
```

Real tokens must not be committed; delete `.dev.vars` and revoke the temporary API token
after verification.

## 10. Current blockers (2026-12-02)

The following issues cannot be verified unilaterally inside this repository and need real
resources or permissions.

### 10.1 External database origin unreachable

Existing external database:

```text
id:   c5b8… (redacted)
name: vultro-test
host: <db-origin>:3306
db:   <database>
user: <db-user>
type: PostgreSQL
```

Calling the real `/test` after deploying a temporary Worker:

```json
{
  "error": "Server connection attempt failed: Connection Refused",
  "stack": "PostgresError: Server connection attempt failed: Connection Refused"
}
```

Direct connection from this machine:

```text
ERR write CONNECT_TIMEOUT <db-origin>:3306
```

Conclusion:

- the MySQL adapter is complete, but the real connection verification failed;
- the origin's network / auth must be fixed, or a usable MySQL/Postgres connection string
  or a new database connection string must be provided;
- the temporary verification Worker has been deleted.

### 10.2 Cloudflare billing API 403

```text
GET /accounts/:id/billable-usage
403 Authentication error
```

Even after adding Billing Read to the token, it still returns 403.

Needed:

- account-level Cloudflare billing permission;
- or a user-provided billing endpoint (`VULTRO_CLOUD_BILLING_URL` /
  `VULTRO_CLOUD_BILLING_TOKEN`).

### 10.3 Coordinator auto-scaling not load-tested for real

The Coordinator + KV + countryMap/regionMap routing of `global-auto` is complete:

- KV / countryMap / regionMap have been verified in a real deployment;
- the Coordinator's scale-out logic based on connection count is tested with a fake DO SQLite.

Not yet verified:

- multiple real SyncDO shards continuously reporting their connection counts;
- the Coordinator writing to KV once the connection count crosses the threshold, and the
  Worker then selecting the new shard.

Needed:

- a multi-client connection load test;
- or a multi-region test deployment that is allowed to keep running.

### 10.4 Real MySQL connection not verified

MySQL dialect translation, CRUD, search/vector, history and Runtime restart are covered by
a fake MySQL client; but there is no real MySQL server.

Needed:

```text
mysql://user:password@host:3306/database
```

or a MySQL connection string.

### 10.5 Verifications that still pass

```text
✓ bun test: 260 pass / 0 fail (41 files, 1022 assertions)
✓ typecheck: 141 files with no errors
✓ check:backend: passed (1 warning)
✓ apps/play vite build succeeded
✓ E2E all passed
```