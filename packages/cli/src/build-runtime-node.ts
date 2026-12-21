/**
 * Node 生产构建产物的运行时入口：由 vultro build --runtime node 生成的 target JS 调用。
 *
 * 环境变量解析在 build-runtime-common.ts，这里只负责注入 Node 平台适配器。
 */
import { startBuildServerWith, type BuildRegistry } from "./build-runtime-common.ts";
import { startRuntimeServer } from "./server-runtime-node.ts";

export type { BuildRegistry };

/** 启动 Node 生产后端服务；收到 SIGINT / SIGTERM 清理完成后 resolve。 */
export async function startBuildServer(registry: BuildRegistry): Promise<void> {
  await startBuildServerWith(registry, startRuntimeServer);
}
