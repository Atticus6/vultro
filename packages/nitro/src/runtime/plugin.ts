/// <reference path="./convex-registry.d.ts" />

/** Nitro 生命周期内只创建一个 Core 引擎，供 HTTP 和 WebSocket 共享。 */
import { mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { createHttpHandler, Engine, SyncEngine } from "@vultro/core";
import { definePlugin } from "nitro";
import registry from "#vultro/convex-registry";
import { adaptConvexFunctions } from "./convex-functions";
import { createSqlDatabase } from "./sqlite";
import { createStorageKv } from "./storage";

let runtime:
  | {
      engine: Engine;
      http: ReturnType<typeof createHttpHandler>;
      sync: SyncEngine;
    }
  | undefined;

/** 供 Nitro 路由获取已初始化的运行时。Nitro 会等待异步插件启动后再处理请求。 */
export function useConvexRuntime() {
  if (!runtime) throw new Error("Convex 运行时尚未启动");
  return runtime;
}

export default definePlugin(async (nitroApp) => {
  const configuredPath =
    process.env.CONVEX_SQLITE_PATH || ".data/convex.sqlite";
  const path =
    configuredPath === ":memory:" ? configuredPath : resolve(configuredPath);
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  let engine: Engine;
  let temporaryStorage: string | undefined;
  const adminToken = process.env.CONVEX_ADMIN_TOKEN || undefined;
  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.run("PRAGMA journal_mode = WAL");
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
      database: createSqlDatabase(db),
      kv: await createStorageKv(db, storageDirectory),
      deploymentUrl: process.env.CONVEX_URL || undefined,
      adminToken,
    });
  } catch (error) {
    db.close();
    if (temporaryStorage) {
      await rm(temporaryStorage, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
    throw error;
  }

  const sync = new SyncEngine({ engine, adminToken });
  runtime = { engine, http: createHttpHandler(engine), sync };
  nitroApp.hooks.hook("close", async () => {
    sync.close();
    engine.close();
    db.close();
    runtime = undefined;
    if (temporaryStorage)
      await rm(temporaryStorage, { recursive: true, force: true });
  });
});
