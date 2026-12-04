/**
 * ============================================================================
 * @vultro/runtime-cloud/worker
 * ============================================================================
 *
 * 运行在 `workerd` 沙箱内部的极简 Vultro Worker 入口。
 *
 * 复用 `@vultro/runtime-cf` 的 `VultroDO` / `VultroSyncDO` 与路由分发，
 * 不包含任何 Node / 宿主侧打包或进程依赖，确保 Vite 打进 `workerd` 时
 * 产物体积最小、结构清晰。
 */

export {
  createRuntime,
  createRuntimeWorker,
  defineWorker,
  type DefineWorkerOptions,
  type RuntimeEnv,
  type WorkerComposition,
} from "@vultro/runtime-cf";
