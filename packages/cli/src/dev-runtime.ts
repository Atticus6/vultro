/**
 * 独立 dev 服务的运行时入口：由 vultro dev 生成的 target JS 文件调用。
 *
 * 该文件会被 Bun.build 打包进 .vultro/dev/index.js，再由 CLI spawn Bun 执行。
 * 环境变量解析与 agent status 维护放在本文件，Engine / Server 装配复用
 * server-runtime.ts；收到 SIGINT / SIGTERM 后由共用运行时负责清理。
 */
import { resolve } from "node:path";
import { normalizePathPrefix } from "@vultro/core";
import { writeAgentStatus } from "./agent-status.ts";
import { startRuntimeServer, type RuntimeRegistry } from "./server-runtime.ts";

/** 生成入口传入的 Convex 项目注册表（保留 dev 命名）。 */
export type DevRegistry = RuntimeRegistry;

/** 启动 dev 阶段的 Bun 服务；Promise 在收到退出信号并清理完成后 resolve。 */
export async function startDevServer(registry: DevRegistry): Promise<void> {
  const rootDir = process.cwd();
  const host = process.env.VULTRO_DEV_HOST || "127.0.0.1";
  const port = Number(process.env.VULTRO_DEV_PORT || 3100);
  const prefix = normalizePathPrefix(
    process.env.VULTRO_DEV_PREFIX ?? registry.prefix ?? "",
  );
  const adminToken =
    process.env.VULTRO_DEV_ADMIN_TOKEN ||
    process.env.CONVEX_ADMIN_TOKEN ||
    process.env.VULTRO_ADMIN_TOKEN ||
    undefined;
  const deploymentUrl =
    process.env.VULTRO_DEV_DEPLOYMENT_URL ||
    process.env.CONVEX_URL ||
    process.env.VULTRO_URL ||
    undefined;

  const configuredPath =
    process.env.VULTRO_DEV_DB_PATH ||
    process.env.CONVEX_SQLITE_PATH ||
    ".vultro/data/convex.sqlite";
  const dbPath =
    configuredPath === ":memory:"
      ? ":memory:"
      : resolve(rootDir, configuredPath);
  const configuredStorage =
    process.env.VULTRO_DEV_STORAGE_DIR || process.env.CONVEX_STORAGE_DIR;
  const startedAt = new Date().toISOString();

  await startRuntimeServer({
    registry,
    host,
    port,
    prefix,
    ...(adminToken ? { adminToken } : {}),
    ...(deploymentUrl ? { deploymentUrl } : {}),
    dbPath,
    ...(configuredStorage
      ? { storageDirectory: resolve(rootDir, configuredStorage) }
      : {}),
    dev: true,
    onListening({ url }) {
      writeAgentStatus(rootDir, {
        pid: process.pid,
        startedAt,
        runtime: "bun",
        backendUrl: url,
        ready: true,
        stopped: false,
      });
    },
    onStopping() {
      writeAgentStatus(rootDir, { ready: false, stopped: true });
    },
  });
}
