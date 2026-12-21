/**
 * 生产构建运行时的公共逻辑：读取部署环境变量并调用对应平台的 startRuntimeServer。
 *
 * Bun / Node 入口只需要各自传入平台适配器，监听地址、端口、前缀、数据库路径、
 * 存储目录和鉴权配置都保持完全一致。
 */
import { resolve } from "node:path";
import { normalizePathPrefix } from "@vultro/core";
import { localize } from "./i18n.ts";
import type { RuntimeRegistry, RuntimeServerOptions } from "./server-runtime-common.ts";

/** 构建入口传入的 Convex 项目注册表。 */
export type BuildRegistry = RuntimeRegistry;

/** 读取第一个非空环境变量；空字符串按未设置处理。 */
function envValue(...names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined && value.trim() !== "") return value;
  }
  return undefined;
}

/** 解析并校验监听端口，避免 NaN / 越界值传给服务器。 */
function resolvePort(): number {
  const raw = envValue("VULTRO_PORT", "PORT") ?? "3100";
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(localize(`Invalid port: ${raw}`, `无效的端口：${raw}`));
  }
  return port;
}

/**
 * 解析生产环境配置并启动服务。
 *
 * 支持的环境变量：
 * - `VULTRO_HOST` / `HOST`：监听地址，默认 `127.0.0.1`；
 * - `VULTRO_PORT` / `PORT`：监听端口，默认 `3100`；
 * - `VULTRO_PREFIX` / `CONVEX_PREFIX`：挂载前缀，默认空（也可由构建时写入）；
 * - `VULTRO_DB_PATH` / `CONVEX_SQLITE_PATH`：SQLite 文件，默认 `.vultro/data/convex.sqlite`；
 * - `VULTRO_STORAGE_DIR` / `CONVEX_STORAGE_DIR`：文件存储目录，默认 `<dbPath>.files`；
 * - `VULTRO_ADMIN_TOKEN` / `CONVEX_ADMIN_TOKEN`：管理 token；
 * - `VULTRO_URL` / `CONVEX_URL`：对外暴露的 deployment URL。
 */
export async function startBuildServerWith(
  registry: BuildRegistry,
  startRuntime: (options: RuntimeServerOptions) => Promise<void>,
): Promise<void> {
  const rootDir = process.cwd();
  const host = envValue("VULTRO_HOST", "HOST") ?? "127.0.0.1";
  const port = resolvePort();
  const prefix = normalizePathPrefix(
    envValue("VULTRO_PREFIX", "CONVEX_PREFIX") ?? registry.prefix ?? "",
  );
  const adminToken = envValue("VULTRO_ADMIN_TOKEN", "CONVEX_ADMIN_TOKEN");
  const deploymentUrl = envValue("VULTRO_URL", "CONVEX_URL");
  const dbPathConfig =
    envValue("VULTRO_DB_PATH", "CONVEX_SQLITE_PATH") ?? ".vultro/data/convex.sqlite";
  const dbPath =
    dbPathConfig === ":memory:" ? ":memory:" : resolve(rootDir, dbPathConfig);
  const storageConfig = envValue("VULTRO_STORAGE_DIR", "CONVEX_STORAGE_DIR");

  await startRuntime({
    registry,
    host,
    port,
    prefix,
    ...(adminToken ? { adminToken } : {}),
    ...(deploymentUrl ? { deploymentUrl } : {}),
    dbPath,
    ...(storageConfig ? { storageDirectory: resolve(rootDir, storageConfig) } : {}),
    dev: false,
    onListening({ url }) {
      console.log(
        localize(`➜ Vultro backend listening on ${url}`, `➜ Vultro 后端已监听 ${url}`),
      );
    },
    onStopping() {
      console.log(localize("➜ Vultro backend stopped", "➜ Vultro 后端已停止"));
    },
  });
}
