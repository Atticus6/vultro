/**
 * Bun 生产构建产物的运行时入口：由 vultro build --runtime bun 生成的 target JS 调用。
 *
 * 环境变量解析在 build-runtime-common.ts，这里只负责注入 Bun 平台适配器。
 */
import { startBuildServerWith, type BuildRegistry } from "./build-runtime-common.ts";
import { startRuntimeServer } from "./server-runtime.ts";

export type { BuildRegistry };

/** 启动 Bun 生产后端服务；收到 SIGINT / SIGTERM 清理完成后 resolve。 */
export async function startBuildServer(registry: BuildRegistry): Promise<void> {
  await startBuildServerWith(registry, startRuntimeServer);
}
