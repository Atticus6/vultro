# @vultro/runtime-bun

The **Bun runtime adapter layer** for `@vultro/core`: `Bun.serve` + `Bun.SQL` (SQLite file).

## Usage

This package only provides a **handler**; the application starts `Bun.serve` itself:

```ts
import { createBunHandler, createBunRuntime } from "@vultro/runtime-bun";
import index from "./index.html";

const runtime = await createBunRuntime({
  schema,
  modules: { messages },
  // Data directory: SQLite and file bytes both live here, so one backup is enough
  dataDir: ".vultro",
});

const handler = createBunHandler(runtime);

Bun.serve({
  port: 3000,
  // Register only the landing page as an HTML route; every other path falls through to fetch
  routes: { "/": index },
  // server must be passed: WebSocket upgrades need server.upgrade()
  fetch(req, server) {
    return handler.fetch(req, server);
  },
  websocket: handler.websocket,
});
```

### Why a handler and no server

- **Route composition belongs to the application**: how the frontend is mounted (HTML
  import / static directory / no page at all) and whether extra routes are needed should
  not be locked down by the library;
- `Bun.HTMLBundle` can only be used as a `routes` value; putting it into
  `new Response()` only yields `"[object HTMLBundle]"`, so `Bun.serve` must be called on
  the application side;
- the handler is a plain object (`{ fetch, websocket }`) that can be spread into any
  `Bun.serve` configuration and called directly from tests.

### Watch the precedence of `routes`

`routes` take precedence **over** the handler's `fetch`. That is why only `"/": index`
is registered: with `"/*": index`, `/health` and `/api/*` would be swallowed by the HTML
wildcard and return a page instead of JSON.

### Always pass `server` to the handler

```ts
fetch(req, server) { return handler.fetch(req, server); }
```

WebSocket upgrades depend on `server.upgrade()`. Writing `fetch(req)` makes
`WS /api/<version>/sync` return 500 immediately and live subscriptions stop working
entirely.

## How the two runtimes map to each other

| Capability        | Cloudflare (`@vultro/runtime-cf`) | Bun (this package)             |
| ----------------- | --------------------------------- | ------------------------------ |
| HTTP              | Worker `fetch`                    | `Bun.serve`                    |
| Storage           | DO SQLite / D1                    | `Bun.SQL` + SQLite file        |
| Transaction order | single DO instance                | in-process Mutex (one process) |
| WebSocket         | `WebSocketPair`                   | `server.upgrade`               |
| Scheduled jobs    | DO `alarm`                        | `setTimeout`                   |
| Sync protocol     | core's `SyncEngine`               | the same `SyncEngine`          |

## Key design: reuse the D1 async storage path

`Bun.SQL` is an async API, while core's synchronous `DocumentStore` needs a synchronous
`exec()`. This package does not rewrite storage; it reuses core's existing
`D1CachedDocumentStore`: an in-memory Map acts as the read/write cache and commits go to
SQL asynchronously, with an interface identical to the synchronous store. `sql.ts` only
converts `Bun.SQL`'s return shape (an array with `count` / `command` properties) into D1's
`{ results }` shape.

The benefit is that transactions, indexes, the query builder and schema validation run
through exactly the same code as the Cloudflare version.

## Live subscriptions

`createBunRuntime` forwards every commit to `SyncEngine` through
`runtime.setCommitListener()`. That is the key to live subscriptions: the Cloudflare
version notifies `SyncDO` from `VultroDO`'s `onCommit`, while the Bun version has no
separate DO and must perform that forwarding inside the same process.

## File storage (ctx.storage)

Files are stored in two layers: **metadata** (id / size / sha256 / contentType) in SQLite
and **bytes** in a `BlobStore` adapter. Metadata must be synchronously readable
(`getMetadata` / `list` are both synchronous), while bytes are large and belong on object
storage or disk.

### Default: local disk

Passing only `dataDir` is enough: without `blobs` the bytes go to local disk under the
data directory's `blobs/`:

```text
.vultro/
  data.sqlite
  blobs/
    objects/<storageId>            # bytes
    objects/<storageId>.meta.json  # contentType / size
```

Backing up the data directory backs up documents and files together, so operations only
have to remember one path.

### Choosing a backend

```ts
import { createLocalBlobStore } from "@vultro/storage-local";
import { createS3BlobStore } from "@vultro/storage-s3";

// 1. No blobs: local disk by default (internally createLocalBlobStore)
await createBunRuntime({ modules, dataDir: ".vultro" });

// 2. Only base64 copies in SQLite (tiny files, one less directory)
await createBunRuntime({ modules, dataDir, blobs: "none" });

// 3. Local disk in another directory
await createBunRuntime({
  modules,
  dataDir,
  blobs: createLocalBlobStore({ root: "/data/blobs" }),
});

// 4. S3 (AWS or a compatible implementation such as MinIO)
await createBunRuntime({
  modules,
  dataDir,
  blobs: createS3BlobStore({
    bucket: "my-bucket",
    region: "us-east-1",
    accessKeyId: process.env.S3_ACCESS_KEY_ID!,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY!,
    // MinIO / private deployments need an explicit endpoint
    endpoint: process.env.S3_ENDPOINT,
    prefix: "my-app", // several deployments in the same bucket
  }),
});
```

`blobs` only accepts `"none"` or an already constructed `BlobStore`; without it the
default local-disk backend is used. That way the runtime does not need to know the
configuration shape of each backend, and a new backend only has to implement the
`BlobStore` interface.

### Object keys

The logical key is `<namespace>/objects/<storageId>`, **without a prefix** — the prefix
is decided by each adapter's own `prefix` / `root` configuration. This lets the same
metadata move between backends as long as the prefix configuration lines up.

### S3 uses Bun's native implementation

`createS3BlobStore` uses Bun's built-in `Bun.S3Client` and **does not pull in the AWS
SDK**:

- signing (SigV4), retries, multipart and concurrency are all handled natively by Bun;
- works with AWS S3 and compatible services such as the S3 gateways of MinIO / R2;
- the object-storage-compatible `x-amz-content-sha256: UNSIGNED-PAYLOAD` is valid too.

The adapter itself only does two things: add `prefix` to the logical key and adapt
`S3File` into `{ bytes, contentType }`.

> Note: `S3File.type` is a lazy property that always returns an empty string (it issues
> no request), so the MIME type must be read from the `stat()` response headers — the
> adapter already does that.

### Caveats when switching backends

Metadata stays in SQLite, so switching backends does not affect the registered file list.
But **old files are not migrated automatically**: after the switch their bytes are
unreadable and it falls back to the SQLite copy; when dual writes were never enabled,
downloads return 404.

## System endpoints and "local" trust

The system endpoints `_system/frontend/*`, `/api/json_schemas`, `/api/shapes2` and
`/api/app_metrics/*` only accept two kinds of requests:

1. carrying the correct `adminToken` (`Authorization: Convex <token>`);
2. coming from a **local** connection (enabled by default to ease local development).

"Local" is decided from the real socket address of `server.requestIP()`, **not** the Host
header (`Host` is client-forgeable, and using it would bypass authentication outright).

### Deployed behind a reverse proxy

Behind a same-host nginx / Caddy the socket address is always `127.0.0.1`, so public
requests would be misclassified as local. To prevent that, a request carrying a
forwarding header (`x-forwarded-for` / `x-real-ip` / `forwarded`) is **no longer**
treated as local — only the proxy knows the real origin, and clients can forge these
headers too, so not trusting is better than guessing.

Pick one of the following for such deployments:

```ts
// 1. Configure adminToken; the system endpoints then accept only the token
await createBunRuntime({ ..., adminToken: process.env.VULTRO_ADMIN_TOKEN });

// 2. Switch local token-less access off entirely
await createBunRuntime({ ..., trustLocalhost: false });
```
