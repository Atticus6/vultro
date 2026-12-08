/**
 * ============================================================================
 * @vultro/runtime-cloud/worker
 * ============================================================================
 *
 * A minimal Vultro Worker entry point that runs inside the `workerd` sandbox.
 *
 * It reuses `VultroDO` / `VultroSyncDO` and the routing dispatch from
 * `@vultro/runtime-cf` and contains no Node / host-side bundling or process
 * dependencies, keeping the Vite bundle for `workerd` small and its structure clear.
 */

export {
  createRuntime,
  createRuntimeWorker,
  defineWorker,
  type DefineWorkerOptions,
  type RuntimeEnv,
  type WorkerComposition,
} from "@vultro/runtime-cf";
