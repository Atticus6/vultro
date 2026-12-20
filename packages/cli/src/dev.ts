/**
 * vultro dev：不依赖 Nitro 的独立 Bun 后端开发服务。
 *
 * - 默认监听 127.0.0.1:3100；
 * - 使用 bun:sqlite + .vultro/data 存文档和文件；
 * - 用 Core 的 createHttpHandler / SyncEngine 处理 HTTP 和 WebSocket；
 * - 监听 convex/ 变更，自动 codegen 并热替换运行时；
 * - 写入 .vultro/agent/status.json，供 vultro mcp 自动发现。
 */
import { existsSync, mkdirSync, watch, type FSWatcher } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Database } from "bun:sqlite";
import {
  createHttpHandler,
  Engine,
  normalizePathPrefix,
  SyncEngine,
  type ComponentDefinitionInput,
  type KeyValueStore,
  type SqlDatabase,
  type SqlStatement,
  type SyncConnection,
} from "@vultro/core";
import type { CliOptions } from "./args.ts";
import { defaultOptions } from "./args.ts";
import { writeAgentStatus } from "./agent-status.ts";
import { detectCodegenMode, generate } from "./codegen.ts";
import { localize } from "./i18n.ts";
import { findProjectDir, loadProject, type ProjectComponent } from "./project.ts";

/** 默认开发端口；独立于 Nitro。 */
export const DEFAULT_DEV_PORT = 3100;
/** 默认监听地址。 */
const DEFAULT_DEV_HOST = "127.0.0.1";
/** 托管控制台 origin，允许其跨域连接本机 dev。 */
const DEV_DASHBOARD_ORIGIN = "https://dashboard-embedded.vultro.app";

/** 一次可替换的运行时集合。 */
interface RuntimeState {
  engine: Engine;
  http: ReturnType<typeof createHttpHandler>;
  sync: SyncEngine;
}

interface DevContext {
  rootDir: string;
  prefix: string;
  adminToken?: string;
  deploymentUrl?: string;
  database: SqlDatabase;
  kv: KeyValueStore;
  codegen: boolean;
  version: number;
}

/** 把 Bun sqlite 适配为 Core 的 SqlDatabase。 */
function createSqlDatabase(db: Database): SqlDatabase {
  return {
    dialect: "sqlite",
    prepare(sql): SqlStatement {
      const query = db.query(sql);
      const statement = (params: unknown[]): SqlStatement => ({
        bind: (...values: unknown[]) => statement([...params, ...values]),
        all: async <T = Record<string, unknown>>() =>
          query.all(...(params as never[])) as T[],
        get: async <T = Record<string, unknown>>() =>
          (query.get(...(params as never[])) as T | null) ?? null,
        run: async () => query.run(...(params as never[])),
      });
      return statement([]);
    },
    async exec(sql: string) {
      db.run(sql);
    },
    execSync<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] {
      return db.query(sql).all(...(params as never[])) as T[];
    },
    transactionSync<T>(callback: () => T): T {
      return db.transaction(callback).immediate();
    },
  };
}

/** 本地文件存储 KV：元数据 / 上传 token 存 SQLite，文件内容存 .vultro/data/<db>.files。 */
async function createStorageKv(
  db: Database,
  directory: string,
): Promise<KeyValueStore> {
  const { mkdir, readFile, rename, rm, writeFile } = await import("node:fs/promises");
  await mkdir(directory, { recursive: true });
  db.run(
    "CREATE TABLE IF NOT EXISTS _vultro_kv (key TEXT PRIMARY KEY, value BLOB NOT NULL)",
  );
  const read = db.query<{ value: string }, [string]>(
    "SELECT value FROM _vultro_kv WHERE key = ?",
  );
  const write = db.query(
    "INSERT OR REPLACE INTO _vultro_kv (key, value) VALUES (?, ?)",
  );
  const remove = db.query("DELETE FROM _vultro_kv WHERE key = ?");
  const list = db.query<{ key: string }, [string]>(
    "SELECT key FROM _vultro_kv WHERE instr(key, ?) = 1",
  );
  const objectPrefix = "storage/objects/";

  function objectPath(key: string): string | null {
    const id = key.slice(objectPrefix.length);
    return key.startsWith(objectPrefix) && /^[0-9a-f]{36}$/.test(id)
      ? join(directory, id)
      : null;
  }

  async function writeObject(key: string, value: Uint8Array): Promise<void> {
    const path = objectPath(key);
    if (!path) throw new Error(`无效的 Convex 文件键：${key}`);
    const temporaryPath = `${path}.${crypto.randomUUID()}.tmp`;
    try {
      await writeFile(temporaryPath, value, { flush: true });
      await rename(temporaryPath, path);
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  const legacy = db.query<{ key: string; value: Uint8Array }, []>(
    "SELECT key, value FROM _vultro_kv WHERE key GLOB 'storage/objects/*' ORDER BY key LIMIT 1",
  );
  for (let row = legacy.get(); row; row = legacy.get()) {
    await writeObject(row.key, row.value);
    remove.run(row.key);
  }

  return {
    async getItem(key) {
      const row = read.get(key);
      return row ? JSON.parse(row.value) : null;
    },
    async setItem(key, value) {
      write.run(key, JSON.stringify(value ?? null));
    },
    async removeItem(key) {
      if (key.startsWith(objectPrefix)) {
        const path = objectPath(key);
        if (path) await rm(path, { force: true });
        return;
      }
      remove.run(key);
    },
    async getItemRaw(key) {
      const path = objectPath(key);
      if (!path) return null;
      try {
        return await readFile(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    setItemRaw: writeObject,
    async getKeys(prefix) {
      return list.all(prefix ?? "").map(({ key }) => key);
    },
  };
}

function isLoopbackIP(address: string | undefined): boolean {
  const ip = address?.toLowerCase().replace(/^::ffff:/, "");
  return Boolean(ip && /^(?:127(?:\.\d{1,3}){3}|::1)$/.test(ip));
}

function isLoopbackURL(url: URL | null): boolean {
  return Boolean(url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
}

/** 仅开发模式接纳本机 / 托管 Dashboard 来源，避免外部网页随意调用本地接口。 */
function isLocalDevRequest(request: Request, address: string | undefined): boolean {
  if (!isLoopbackIP(address)) return false;
  if (!isLoopbackURL(URL.parse(request.url))) return false;
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded && !forwarded.split(",").every((ip) => isLoopbackIP(ip.trim()))) {
    return false;
  }
  const origin = request.headers.get("origin");
  if (origin) {
    return origin === DEV_DASHBOARD_ORIGIN || isLoopbackURL(URL.parse(origin));
  }
  return request.headers.get("sec-fetch-site") !== "cross-site";
}

/** 递归构建组件注册对象，结构与 Nitro registry 生成的一致。 */
function componentRegistration(component: ProjectComponent): ComponentDefinitionInput {
  return {
    ...(component.rawSchema !== undefined ? { schema: component.rawSchema } : {}),
    modules: Object.fromEntries(
      component.modules.map((module) => [module.name, module.raw]),
    ),
    components: Object.fromEntries(
      component.children.map((child) => [child.name, componentRegistration(child)]),
    ),
  };
}

/** 读取并构建一个运行时；每次 reload 都重新 import 用户模块。 */
async function buildRuntime(context: DevContext): Promise<RuntimeState> {
  const { rootDir } = context;
  const convexDir = join(rootDir, "convex");
  context.version = Date.now();
  const version = context.version;

  if (context.codegen) {
    const detected = detectCodegenMode(convexDir);
    await generate(
      {
        ...defaultOptions(),
        command: "codegen",
        dir: rootDir,
        typecheck: "disable",
        staticApi: detected.staticApi,
        staticDataModel: detected.staticDataModel,
      },
      { refreshModules: true, moduleVersion: version },
    );
  }

  const project = await loadProject({
    dir: rootDir,
    refreshModules: true,
    bootstrapGeneratedServer: true,
    moduleVersion: version,
  });
  if (project.moduleErrors.length > 0) {
    throw new Error(
      [
        localize("The following modules failed to load:", "以下模块加载失败："),
        ...project.moduleErrors.map(
          (error) => `  - ${error.relativePath}: ${error.message}`,
        ),
      ].join("\n"),
    );
  }

  // http.ts 不包含可调用 UDF，不会被放进 project.modules，这里单独 import。
  const httpPath = project.sourceFiles.find((file) =>
    /^http\.[^.]+$/.test(file.slice(project.convexDir.length + 1)),
  );
  const httpRouters: unknown[] = [];
  if (httpPath) {
    const loaded = (await import(
      `${pathToFileURL(httpPath).href}?v=${version}`
    )) as Record<string, unknown>;
    const router = loaded.default ?? loaded.httpRouter;
    if (router) httpRouters.push(router);
  }

  const engine = await Engine.create({
    prefix: context.prefix,
    ...(project.rawSchema !== undefined ? { schema: project.rawSchema } : {}),
    modules: Object.fromEntries(
      project.modules.map((module) => [module.name, module.raw]),
    ),
    components: Object.fromEntries(
      project.components.map((component) => [
        component.name,
        componentRegistration(component),
      ]),
    ),
    httpRouters,
    ...(project.crons !== undefined ? { crons: project.crons } : {}),
    database: context.database,
    kv: context.kv,
    ...(context.deploymentUrl ? { deploymentUrl: context.deploymentUrl } : {}),
    ...(context.adminToken ? { adminToken: context.adminToken } : {}),
  });
  const sync = new SyncEngine({
    engine,
    ...(context.adminToken ? { adminToken: context.adminToken } : {}),
  });
  return { engine, http: createHttpHandler(engine), sync };
}

/** 生成给开发者复制的 Dashboard 链接。 */
function dashboardLink(
  options: CliOptions,
  backendUrl: string,
  adminToken?: string,
): string | undefined {
  if (options.dashboardUrl === false) return undefined;
  const base =
    options.dashboardUrl ??
    process.env.DASHBOARD_URL ??
    "https://dashboard-embedded.vultro.app/";
  const url = new URL(base);
  url.searchParams.set("deploymentUrl", backendUrl);
  url.searchParams.set("adminKey", adminToken || "local");
  return url.href;
}

/** 启动独立 dev server，收到 SIGINT/SIGTERM 后清理并返回 0。 */
export async function runDev(options: CliOptions): Promise<number> {
  const rootDir = findProjectDir(options.dir);
  const host = options.devHost || DEFAULT_DEV_HOST;
  const port = options.devPort ?? DEFAULT_DEV_PORT;
  const prefix = normalizePathPrefix(
    process.env.VULTRO_PREFIX ?? process.env.CONVEX_PREFIX ?? "",
  );
  const adminToken =
    process.env.CONVEX_ADMIN_TOKEN ?? process.env.VULTRO_ADMIN_TOKEN ?? undefined;
  const persisted = options.persist !== false;
  const configuredPath =
    process.env.CONVEX_SQLITE_PATH ||
    (persisted ? ".vultro/data/convex.sqlite" : ":memory:");
  const dbPath =
    configuredPath === ":memory:"
      ? ":memory:"
      : persisted
        ? resolve(rootDir, configuredPath)
        : ":memory:";
  if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });

  const db = new Database(dbPath);
  let temporaryStorage: string | undefined;
  let watcher: FSWatcher | undefined;
  let runtime: RuntimeState | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let reloadTimer: ReturnType<typeof setTimeout> | undefined;
  let closing = false;
  let reloading = false;
  let reloadAgain = false;

  const startedAt = new Date().toISOString();
  const normalizedHost =
    host === "0.0.0.0" || host === "::"
      ? host === "::"
        ? "[::1]"
        : "127.0.0.1"
      : host.includes(":") && !host.startsWith("[")
        ? `[${host}]`
        : host;
  const backendUrl = `http://${normalizedHost}:${port}${prefix}`.replace(/\/+$/, "");
  const deploymentUrl = process.env.CONVEX_URL || process.env.VULTRO_URL || undefined;
  const sockets = new Map<object, { sync: SyncEngine; connection: SyncConnection }>();

  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.run("PRAGMA journal_mode = WAL");
    const configuredStorage = process.env.CONVEX_STORAGE_DIR;
    if (!configuredStorage && dbPath === ":memory:") {
      temporaryStorage = await mkdtemp(join(tmpdir(), "vultro-dev-storage-"));
    }
    const storageDirectory = configuredStorage
      ? resolve(rootDir, configuredStorage)
      : (temporaryStorage ?? `${dbPath}.files`);
    const kv = await createStorageKv(db, storageDirectory);
    const context: DevContext = {
      rootDir,
      prefix,
      adminToken,
      deploymentUrl,
      database: createSqlDatabase(db),
      kv,
      codegen: options.codegen !== false,
      version: Date.now(),
    };

    runtime = await buildRuntime(context);

    const syncPathPattern = new RegExp(
      `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/api/[^/]+/sync/?$`,
    );

    const swapRuntime = async (): Promise<void> => {
      if (closing || reloading) {
        if (reloading) reloadAgain = true;
        return;
      }
      reloading = true;
      try {
        const next = await buildRuntime(context);
        const previous = runtime;
        runtime = next;
        // 关闭旧 WebSocket，让客户端自动重连到新运行时。
        for (const ws of sockets.keys()) {
          try {
            (ws as { close(code?: number, reason?: string): void }).close(
              1012,
              "runtime restarted",
            );
          } catch {
            // 已断开的 socket 忽略。
          }
        }
        sockets.clear();
        previous?.sync.close();
        previous?.engine.close();
        console.log(localize("➜ Backend reloaded", "➜ 后端已重新加载"));
      } catch (error) {
        console.error(
          localize(
            `✖ reload failed: ${error instanceof Error ? error.message : String(error)}`,
            `✖ 重新加载失败：${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      } finally {
        reloading = false;
        if (reloadAgain && !closing) {
          reloadAgain = false;
          scheduleReload();
        }
      }
    };

    const scheduleReload = (): void => {
      if (closing) return;
      if (reloadTimer) clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => {
        reloadTimer = undefined;
        void swapRuntime();
      }, 120);
    };

    const convexDir = join(rootDir, "convex");
    if (existsSync(convexDir)) {
      try {
        watcher = watch(convexDir, { recursive: true }, (_event, filename) => {
          const name = filename ? String(filename) : "";
          if (name.includes("_generated") || name.includes("node_modules")) return;
          scheduleReload();
        });
      } catch (error) {
        console.warn(
          localize(
            `! File watch unavailable: ${error instanceof Error ? error.message : String(error)}`,
            `! 无法监听文件变化：${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      }
    }

    server = Bun.serve<{ local: boolean }>({
      hostname: host,
      port,
      fetch: async (request, bunServer) => {
        const local = isLocalDevRequest(request, bunServer.requestIP(request)?.address);
        const pathname = new URL(request.url).pathname;
        if (
          request.headers.get("upgrade")?.toLowerCase() === "websocket" &&
          syncPathPattern.test(pathname)
        ) {
          if (bunServer.upgrade(request, { data: { local } })) return undefined;
          return new Response("WebSocket upgrade failed", { status: 500 });
        }
        const current = runtime;
        if (!current) {
          return new Response("Vultro dev server is not ready", { status: 503 });
        }
        try {
          return await current.http(request, { local });
        } catch (error) {
          console.error("[vultro] request failed:", error);
          return new Response(
            JSON.stringify({
              status: "error",
              errorMessage: error instanceof Error ? error.message : String(error),
            }),
            {
              status: 500,
              headers: { "content-type": "application/json" },
            },
          );
        }
      },
      websocket: {
        open(ws) {
          const current = runtime;
          if (!current) {
            ws.close(1011, "runtime not ready");
            return;
          }
          const connection = current.sync.attach(
            {
              send: (data) => ws.send(data),
              close: (code, reason) => ws.close(code, reason),
            },
            { local: ws.data?.local === true },
          );
          sockets.set(ws, { sync: current.sync, connection });
        },
        message(ws, message) {
          const state = sockets.get(ws);
          if (!state) return;
          const text =
            typeof message === "string" ? message : new TextDecoder().decode(message);
          void state.sync.receive(state.connection, text);
        },
        close(ws) {
          const state = sockets.get(ws);
          if (state) {
            state.sync.detach(state.connection);
            sockets.delete(ws);
          }
        },
      },
    });

    writeAgentStatus(rootDir, {
      pid: process.pid,
      startedAt,
      runtime: "bun",
      backendUrl,
      ready: true,
      stopped: false,
    });

    console.log(localize(`➜ Backend: ${backendUrl}`, `➜ 后端: ${backendUrl}`));
    console.log(
      localize(
        `➜ Data: ${dbPath === ":memory:" ? ":memory:" : dbPath}`,
        `➜ 数据: ${dbPath === ":memory:" ? ":memory:" : dbPath}`,
      ),
    );
    const dashboard = dashboardLink(
      options,
      backendUrl.replace(/^http:\/\/\[?::1\]?/, "http://localhost"),
      adminToken,
    );
    if (dashboard) {
      console.log(localize(`➜ Dashboard: ${dashboard}`, `➜ 控制台: ${dashboard}`));
    }
  } catch (error) {
    watcher?.close();
    server?.stop(true);
    runtime?.sync.close();
    runtime?.engine.close();
    db.close();
    if (temporaryStorage) {
      await rm(temporaryStorage, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
    throw error;
  }

  return await new Promise<number>((resolveDone) => {
    const close = async (): Promise<void> => {
      if (closing) return;
      closing = true;
      if (reloadTimer) clearTimeout(reloadTimer);
      watcher?.close();
      writeAgentStatus(rootDir, { ready: false, stopped: true });
      for (const ws of sockets.keys()) {
        try {
          (ws as { close(code?: number, reason?: string): void }).close(
            1001,
            "server stopped",
          );
        } catch {
          // socket 可能已断开。
        }
      }
      sockets.clear();
      server?.stop(true);
      runtime?.sync.close();
      runtime?.engine.close();
      db.close();
      if (temporaryStorage) {
        await rm(temporaryStorage, { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      resolveDone(0);
    };
    const onSignal = (): void => {
      void close();
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  });
}
