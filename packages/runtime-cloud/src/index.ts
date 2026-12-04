/**
 * ============================================================================
 * @vultro/runtime-cloud
 * ============================================================================
 *
 * 基于 `cloudflare/workerd` 的极简自托管 Cloud 运行时（类似 `@cloudflare/vite-plugin`
 * 的轻量替代，无 Miniflare / Wrangler 依赖）。
 *
 * 只包含三部分：
 * 1. `bundleCloudWorker`：直接用 Vite 打出 `worker.mjs` 与原生 `.wasm` 资产；
 * 2. `renderWorkerdCapnp`：生成最小 `workerd.capnp`（DO SQLite、R2 桶、静态资源）；
 * 3. `startWorkerd`：启动并托管 `workerd` 子进程（支持通过 `VULTRO_WORKERD_BIN`
 *    或参数切换成自定义二次开发的 `workerd` 二进制）。
 *
 * 运行在 `workerd` 内部的代码请导入 `@vultro/runtime-cloud/worker`。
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
