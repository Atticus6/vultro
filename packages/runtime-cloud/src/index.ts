/**
 * ============================================================================
 * @vultro/runtime-cloud
 * ============================================================================
 *
 * A minimal self-hosted Cloud runtime built on `cloudflare/workerd` (a lightweight
 * replacement for `@cloudflare/vite-plugin` with no Miniflare / Wrangler dependency).
 *
 * It contains only three parts:
 * 1. `bundleCloudWorker`: bundle `worker.mjs` and the native `.wasm` assets with Vite
 *    directly;
 * 2. `renderWorkerdCapnp`: generate the minimal `workerd.capnp` (DO SQLite, R2 bucket,
 *    static assets);
 * 3. `startWorkerd`: start and supervise the `workerd` child process (a custom
 *    `workerd` build can be selected through `VULTRO_WORKERD_BIN` or an option).
 *
 * Code that runs inside `workerd` should import `@vultro/runtime-cloud/worker`.
 */

export {
  escapeCapnpText,
  renderWorkerdCapnp,
  type WorkerdCapnpOptions,
  type WorkerdModuleSpec,
} from "./capnp.ts";

export {
  bundleCloudWorker,
  type BundleCloudWorkerOptions,
  type BundleCloudWorkerResult,
} from "./bundle.ts";

export {
  resolveWorkerdBinary,
  startWorkerd,
  type StartWorkerdOptions,
  type WorkerdInstance,
} from "./workerd.ts";
