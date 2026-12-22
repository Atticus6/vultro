/// <reference types="@vultro/cli/nitro-shared/registry" />
/// <reference path="./convex-registry.d.ts" />

/** Nitro 生命周期内只创建一个 Core 引擎，供 HTTP 和 WebSocket 共享。 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createHttpHandler,
  convexAuthOptions,
  Engine,
  SyncEngine,
} from "@vultro/core";
import { definePlugin } from "nitro";
import registry from "#vultro/convex-registry";
import { adaptConvexFunctions } from "@vultro/cli/nitro-shared/convex-functions";
import {
  clearConvexRuntime,
  setConvexRuntime,
  useConvexRuntime,
} from "@vultro/cli/nitro-shared/state";
import { openDatabase } from "#vultro/sqlite";
import { createStorageKv } from "./storage";

export { useConvexRuntime } from "@vultro/cli/nitro-shared/state";

export default definePlugin(async (nitroApp) => {
  const configuredPath =
    process.env.CONVEX_SQLITE_PATH || ".vultro/data/convex.sqlite";
  const path =
    configuredPath === ":memory:" ? configuredPath : resolve(configuredPath);
  const { database, close } = openDatabase(path);
  let engine: Engine;
  let temporaryStorage: string | undefined;
  const adminToken = process.env.CONVEX_ADMIN_TOKEN || undefined;
  try {
    const configuredStorage = process.env.CONVEX_STORAGE_DIR;
    // 内存数据库默认使用独立临时目录，避免不同实例混用没有对应元数据的文件。
    if (!configuredStorage && path === ":memory:") {
      temporaryStorage = await mkdtemp(join(tmpdir(), "vultro-storage-"));
    }
    const storageDirectory = configuredStorage
      ? resolve(configuredStorage)
      : (temporaryStorage ?? `${path}.files`);
    engine = await Engine.create({
      ...adaptConvexFunctions(registry),
      prefix: registry.prefix,
      database,
      kv: await createStorageKv(database, storageDirectory),
      deploymentUrl: process.env.CONVEX_URL || undefined,
      adminToken,
      convexAuth: convexAuthOptions(
        process.env.VULTRO_AUTH_PRIVATE_KEY,
        process.env.CONVEX_CLOUD_URL,
      ),
    });
  } catch (error) {
    close();
    if (temporaryStorage) {
      await rm(temporaryStorage, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
    throw error;
  }

  const sync = new SyncEngine({ engine, adminToken });
  const runtime = { engine, http: createHttpHandler(engine), sync };
  setConvexRuntime(runtime);
  nitroApp.hooks.hook("close", async () => {
    sync.close();
    engine.close();
    close();
    // 只清理本实例注册的运行时，避免重载时旧实例关闭误清新实例。
    clearConvexRuntime(runtime);
    if (temporaryStorage)
      await rm(temporaryStorage, { recursive: true, force: true });
  });
});
