/**
 * 独立 dev 服务的运行时入口：由 vultro dev 生成的 target JS 文件调用。
 *
 * 该文件会被 Bun.build 打包进 .vultro/dev/index.js，再由 CLI spawn Bun 执行；
 * 收到 SIGINT / SIGTERM 后写完状态、关闭 server 与引擎再退出。
 */
import { mkdirSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
import { writeAgentStatus } from "./agent-status.ts";

/** 生成入口传入的 Convex 项目注册表。 */
export interface DevRegistry {
  modules: Record<string, Record<string, unknown>>;
  schema?: unknown;
  components?: Record<string, ComponentDefinitionInput>;
  httpRouters?: unknown[];
  crons?: unknown;
  prefix?: string;
}

const DEV_DASHBOARD_ORIGIN = "https://dashboard-embedded.vultro.app";

function isLoopbackIP(address: string | undefined): boolean {
  const ip = address?.toLowerCase().replace(/^::ffff:/, "");
  return Boolean(ip && /^(?:127(?:\.\d{1,3}){3}|::1)$/.test(ip));
}

function isLoopbackURL(url: URL | null): boolean {
  return Boolean(
    url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname),
  );
}

/** 仅开发模式接纳本机 / 托管 Dashboard 来源，避免外部网页随意调用本地接口。 */
function isLocalDevRequest(
  request: Request,
  address: string | undefined,
): boolean {
  if (!isLoopbackIP(address)) return false;
  if (!isLoopbackURL(URL.parse(request.url))) return false;
  const forwarded = request.headers.get("x-forwarded-for");
  if (
    forwarded &&
    !forwarded.split(",").every((ip) => isLoopbackIP(ip.trim()))
  ) {
    return false;
  }
  const origin = request.headers.get("origin");
  if (origin) {
    return origin === DEV_DASHBOARD_ORIGIN || isLoopbackURL(URL.parse(origin));
  }
  return request.headers.get("sec-fetch-site") !== "cross-site";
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
    execSync<T = Record<string, unknown>>(
      sql: string,
      ...params: unknown[]
    ): T[] {
      return db.query(sql).all(...(params as never[])) as T[];
    },
    transactionSync<T>(callback: () => T): T {
      return db.transaction(callback).immediate();
    },
  };
}

/** 本地文件存储 KV：元数据存 SQLite，文件内容存 .vultro/data/<db>.files。 */
async function createStorageKv(
  db: Database,
  directory: string,
): Promise<KeyValueStore> {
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

function displayHost(host: string): string {
  if (host === "0.0.0.0") return "127.0.0.1";
  if (host === "::" || host === "[::]") return "[::1]";
  if (host.includes(":") && !host.startsWith("[")) return `[${host}]`;
  return host;
}

/** 启动实际的 Bun.serve 服务；返回值在收到退出信号并清理完成后 resolve。 */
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
  if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });

  const db = new Database(dbPath);
  let temporaryStorage: string | undefined;
  let closing = false;
  const sockets = new Map<
    object,
    { sync: SyncEngine; connection: SyncConnection }
  >();
  const startedAt = new Date().toISOString();
  const backendUrl = `http://${displayHost(host)}:${port}${prefix}`.replace(
    /\/+$/,
    "",
  );

  const markStopped = () => {
    writeAgentStatus(rootDir, { ready: false, stopped: true });
  };

  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.run("PRAGMA journal_mode = WAL");
    const configuredStorage =
      process.env.VULTRO_DEV_STORAGE_DIR || process.env.CONVEX_STORAGE_DIR;
    if (!configuredStorage && dbPath === ":memory:") {
      temporaryStorage = await mkdtemp(join(tmpdir(), "vultro-dev-storage-"));
    }
    const storageDirectory = configuredStorage
      ? resolve(rootDir, configuredStorage)
      : (temporaryStorage ?? `${dbPath}.files`);
    const kv = await createStorageKv(db, storageDirectory);
    const engine = await Engine.create({
      prefix,
      ...(registry.schema !== undefined ? { schema: registry.schema } : {}),
      modules: registry.modules,
      ...(registry.components ? { components: registry.components } : {}),
      httpRouters: registry.httpRouters ?? [],
      ...(registry.crons !== undefined ? { crons: registry.crons } : {}),
      database: createSqlDatabase(db),
      kv,
      ...(deploymentUrl ? { deploymentUrl } : {}),
      ...(adminToken ? { adminToken } : {}),
    });
    const sync = new SyncEngine({
      engine,
      ...(adminToken ? { adminToken } : {}),
    });
    const http = createHttpHandler(engine);
    const syncPathPattern = new RegExp(
      `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/api/[^/]+/sync/?$`,
    );

    const server = Bun.serve<{ local: boolean }>({
      hostname: host,
      port,
      fetch: async (request, bunServer) => {
        const local = isLocalDevRequest(
          request,
          bunServer.requestIP(request)?.address,
        );
        const pathname = new URL(request.url).pathname;
        if (
          request.headers.get("upgrade")?.toLowerCase() === "websocket" &&
          syncPathPattern.test(pathname)
        ) {
          if (bunServer.upgrade(request, { data: { local } })) return undefined;
          return new Response("WebSocket upgrade failed", { status: 500 });
        }
        try {
          return await http(request, { local });
        } catch (error) {
          console.error("[vultro] request failed:", error);
          return new Response(
            JSON.stringify({
              status: "error",
              errorMessage:
                error instanceof Error ? error.message : String(error),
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
          const connection = sync.attach(
            {
              send: (data) => ws.send(data),
              close: (code, reason) => ws.close(code, reason),
            },
            { local: ws.data?.local === true },
          );
          sockets.set(ws, { sync, connection });
        },
        message(ws, message) {
          const state = sockets.get(ws);
          if (!state) return;
          const text =
            typeof message === "string"
              ? message
              : new TextDecoder().decode(message);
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

    await new Promise<void>((resolveDone) => {
      const close = async (): Promise<void> => {
        if (closing) return;
        closing = true;
        markStopped();
        for (const ws of sockets.keys()) {
          try {
            (ws as { close(code?: number, reason?: string): void }).close(
              1001,
              "server stopped",
            );
          } catch {
            // 已断开
          }
        }
        sockets.clear();
        server.stop(true);
        sync.close();
        engine.close();
        db.close();
        if (temporaryStorage) {
          await rm(temporaryStorage, { recursive: true, force: true }).catch(
            () => undefined,
          );
        }
        resolveDone();
      };
      const onSignal = (): void => {
        void close();
      };
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
    });
  } catch (error) {
    markStopped();
    db.close();
    if (temporaryStorage) {
      await rm(temporaryStorage, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
    throw error;
  }
}
