/** Nitro 插件为 HTTP 和 WebSocket 共用的 Convex 运行时管理 SQLite 生命周期。 */
import { resolve } from "node:path";
import { normalizePathPrefix } from "@vultro/core";
import registry from "#vultro-cli/registry";
import settings from "#vultro-cli/settings";
import { openDatabase } from "#vultro-cli/sqlite";
import { definePlugin } from "nitro";
import {
  createRuntimeComponents,
  type RuntimeComponents,
} from "./server-runtime-common.ts";

let components: RuntimeComponents;

/** 获取已由 Nitro 启动插件初始化的 HTTP 和实时同步组件。 */
export function backendRuntime(): RuntimeComponents {
  return components;
}

export default definePlugin(async (app) => {
  // Nitro 的开发 worker 继承 CLI 的工作目录，--dir 指向其他项目时使用实际项目路径。
  const dev = import.meta.dev;
  const rootDir = settings.rootDir ?? process.cwd();
  const configuredDb =
    (dev
      ? process.env.CONVEX_SQLITE_PATH
      : process.env.VULTRO_DB_PATH || process.env.CONVEX_SQLITE_PATH) ||
    (settings.memory ? ":memory:" : ".vultro/data/convex.sqlite");
  const dbPath =
    configuredDb === ":memory:" ? configuredDb : resolve(rootDir, configuredDb);
  const storage =
    (dev ? process.env.VULTRO_DEV_STORAGE_DIR : process.env.VULTRO_STORAGE_DIR) ||
    process.env.CONVEX_STORAGE_DIR;
  const prefix = normalizePathPrefix(
    process.env.VULTRO_PREFIX ?? process.env.CONVEX_PREFIX ?? registry.prefix ?? "",
  );
  const adminToken = dev
    ? process.env.CONVEX_ADMIN_TOKEN || process.env.VULTRO_ADMIN_TOKEN
    : process.env.VULTRO_ADMIN_TOKEN || process.env.CONVEX_ADMIN_TOKEN;
  const deploymentUrl = dev
    ? process.env.CONVEX_URL || process.env.VULTRO_URL
    : process.env.VULTRO_URL || process.env.CONVEX_URL;
  const db = openDatabase(dbPath);
  try {
    components = await createRuntimeComponents(
      {
        registry,
        prefix,
        adminToken,
        deploymentUrl,
        dbPath,
        storageDirectory: storage && resolve(rootDir, storage),
      },
      db.database,
    );
  } catch (error) {
    db.close();
    throw error;
  }
  app.hooks.hook("close", async () => {
    try {
      await components.closeShared();
    } finally {
      db.close();
    }
  });
});
