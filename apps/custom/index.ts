/**
 * ============================================================================
 * custom entry
 * ============================================================================
 *
 * Reuses the `convex/` business code and React frontend of
 * `@vultro/play-shared`, but skips the Vite plugin and composes
 * `createBunRuntime` + `createBunHandler` from `@vultro/runtime-bun` directly.
 *
 * How it differs from `plays/play-bun`:
 * - `plays/play-bun`: Vite frontend + Bun child process (orchestrated by the
 *   Vite plugin);
 * - `apps/custom`: Bun's built-in HTML bundler + `Bun.serve`, showing a fully
 *   custom server orchestration.
 *
 * Route orchestration lives here rather than in the library:
 * `@vultro/runtime-bun` only provides the handler (API + WebSocket), and how the
 * frontend pages are mounted is up to the app. Bun's built-in HTML bundler is
 * used here (`import index from "./index.html"`): it compiles TSX / CSS on
 * demand and injects the dev-time hot reload script, so no Vite build has to run
 * first.
 *
 * `index.html` references this app's `src/client.tsx`, which in turn reuses the
 * shared frontend.
 */

import {
  createBunHandler,
  createBunRuntime,
  componentsManifestPath,
  loadComponentsFromManifest,
  type BlobStore,
} from "@vultro/runtime-bun";
// API prefix shared by backend and frontend; page assets do not follow it (see
// `route-prefix.ts`).
import { createS3BlobStore } from "@vultro/storage-s3";
import { ROUTE_PREFIX } from "@vultro/play-shared/src/route-prefix";
import index from "./index.html";
import schema from "../../plays/play-shared/convex/schema";
import * as crons from "../../plays/play-shared/convex/crons";
import * as demo from "../../plays/play-shared/convex/demo";
import * as documents from "../../plays/play-shared/convex/documents";
import * as e2e from "../../plays/play-shared/convex/e2e";
import * as files from "../../plays/play-shared/convex/files";
import * as http from "../../plays/play-shared/convex/http";
import * as messages from "../../plays/play-shared/convex/messages";
import * as todos from "../../plays/play-shared/convex/todos";

/**
 * Data directory.
 *
 * All persistent data of the app lives here, so backing up one directory backs
 * up everything:
 *
 * ```text
 * .vultro/
 *   data.sqlite               # documents, file metadata, execution logs
 *   blobs/objects/<id>        # file bytes (default local disk backend)
 * ```
 *
 * Defaults to `.vultro/` inside this app and can be overridden with
 * `VULTRO_DATA_DIR`. The whole directory is in `.gitignore`.
 */
const components = await loadComponentsFromManifest(
  `${import.meta.dir}/../../plays/play-shared/convex`,
);
const dataDir = process.env.VULTRO_DATA_DIR ?? `${import.meta.dir}/.vultro`;

const port = Number(process.env.PORT ?? 3000);
const hostname = process.env.HOST ?? "0.0.0.0";

// The Convex Auth component reads CONVEX_CLOUD_URL to validate the token
// issuer; a custom entry bypasses the Vite plugin, so initialize it with the
// same precedence the runtime uses: VULTRO_DEPLOYMENT_URL > local address,
// then the API prefix.
const prefixPath = ROUTE_PREFIX.replace(/^\/+|\/+$/g, "");
const cloudBase = process.env.VULTRO_DEPLOYMENT_URL ?? `http://localhost:${port}`;
process.env.CONVEX_CLOUD_URL ??= `${cloudBase.replace(/\/+$/, "")}${prefixPath ? `/${prefixPath}` : ""}`;

/**
 * File bytes backend selection.
 *
 * When `VULTRO_BLOBSTORE` is unset (or set to `local`) the **default local disk
 * backend** is used: `createBunRuntime` calls `createLocalBlobStore`
 * internally, writing to `<dataDir>/blobs/` next to the database, so backing up
 * the data directory backs up the blobs too.
 *
 * Setting `VULTRO_BLOBSTORE=s3` switches to S3 (AWS or a compatible
 * implementation such as MinIO) and requires these environment variables:
 *
 * - `VULTRO_S3_BUCKET` (required)
 * - `VULTRO_S3_REGION` (defaults to us-east-1)
 * - `VULTRO_S3_ACCESS_KEY_ID` / `VULTRO_S3_SECRET_ACCESS_KEY` (required)
 * - `VULTRO_S3_ENDPOINT` (required for MinIO, optional for AWS)
 * - `VULTRO_S3_PREFIX` (optional, lets one bucket host several deployments)
 *
 * Choosing `none` stores bytes only as the SQLite base64 copy, matching
 * Cloudflare without R2.
 *
 * The return value goes straight into `createBunRuntime({ blobs })`:
 * `undefined` means the default local disk, anything else is a ready-made
 * `BlobStore` instance.
 */
function resolveBlobs(): "none" | BlobStore | undefined {
  const mode = process.env.VULTRO_BLOBSTORE ?? "local";
  if (mode === "none") return "none";
  if (mode === "s3") {
    const bucket = process.env.VULTRO_S3_BUCKET;
    const accessKeyId = process.env.VULTRO_S3_ACCESS_KEY_ID;
    const secretAccessKey = process.env.VULTRO_S3_SECRET_ACCESS_KEY;
    if (!bucket || !accessKeyId || !secretAccessKey) {
      throw new Error(
        "VULTRO_BLOBSTORE=s3 requires VULTRO_S3_BUCKET / VULTRO_S3_ACCESS_KEY_ID / VULTRO_S3_SECRET_ACCESS_KEY",
      );
    }
    return createS3BlobStore({
      bucket,
      accessKeyId,
      secretAccessKey,
      region: process.env.VULTRO_S3_REGION ?? "us-east-1",
      ...(process.env.VULTRO_S3_ENDPOINT
        ? { endpoint: process.env.VULTRO_S3_ENDPOINT }
        : {}),
      ...(process.env.VULTRO_S3_PREFIX ? { prefix: process.env.VULTRO_S3_PREFIX } : {}),
    });
  }
  // `local` (default): let the runtime use the default createLocalBlobStore.
  return undefined;
}

const runtime = await createBunRuntime({
  schema,
  modules: {
    messages,
    e2e,
    files,
    todos,
    demo,
    documents,
    crons,
    http,
  },
  components,
  // Only the directory is given: both SQLite and file bytes land under dataDir.
  dataDir,
  // The runtime appends `prefix` to deploymentUrl automatically; it must not be
  // added here.
  deploymentUrl: process.env.VULTRO_DEPLOYMENT_URL ?? `http://localhost:${port}`,
  prefix: ROUTE_PREFIX,
  adminToken: process.env.VULTRO_ADMIN_TOKEN,
  blobs: resolveBlobs(),
  // Token-free localhost access is on by default (convenient during
  // development); behind a reverse proxy on the same host every socket address
  // looks like 127.0.0.1, so either set VULTRO_TRUST_LOCALHOST=false or
  // configure VULTRO_ADMIN_TOKEN. With false, system endpoints only accept a
  // token.
  trustLocalhost: process.env.VULTRO_TRUST_LOCALHOST !== "false",
});

const handler = createBunHandler(runtime);

const server = Bun.serve({
  port,
  hostname,
  // Only the landing page is registered as an HTML route; every other path
  // (`/api/*`, `/health`, `/_storage/*` …) falls through to the fetch below,
  // where the handler decides.
  //
  // The landing page does **not** follow the API prefix: the prefix only applies
  // to backend endpoints while page assets stay at the root path. The frontend
  // builds the Convex client URL as `window.location.origin + prefix` (see
  // `@vultro/play-shared/src/client`), so the HTML needs no prefix either.
  routes: {
    "/": index,
  },
  // The server handle must be passed to the handler: WebSocket upgrades use
  // `server.upgrade()`, and sync connections fail with 500 without it.
  fetch(req, server) {
    return handler.fetch(req, server);
  },
  websocket: handler.websocket,
});

console.log(`[vultro] custom listening on http://${hostname}:${server.port}`);
console.log(`[vultro] data dir: ${dataDir}`);
if (ROUTE_PREFIX) console.log(`[vultro] route prefix: ${ROUTE_PREFIX}`);

/** Graceful shutdown: flush to disk before closing the database so recent writes are not lost. */
async function shutdown(): Promise<void> {
  server.stop(true);
  await runtime.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
