/**
 * 独立 Bun 后端运行时：dev 与 build 共用 Engine / SyncEngine / Bun.serve 装配。
 *
 * 负责：
 * - 把 bun:sqlite 适配成 Core 的 SqlDatabase；
 * - 把文件内容存到本地目录、元数据存 SQLite 的 KeyValueStore；
 * - 挂载 HTTP 路由与 WebSocket 同步端点；
 * - 监听 SIGINT / SIGTERM，按顺序关闭连接、server、SyncEngine、Engine 与数据库。
 *
 * 开发与生产差异通过 RuntimeServerOptions 传入：dev 允许本机 / 托管 Dashboard
 * 来源免 token 并写 agent status；生产构建 (dev: false) 不信任任何本地来源。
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
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import {
  createHttpHandler,
  Engine,
  SyncEngine,
  type ComponentDefinitionInput,
  type KeyValueStore,
  type SqlDatabase,
  type SqlStatement,
  type SyncConnection,
} from "@vultro/core";

/** 生成入口传入的 Convex 项目注册表。 */
export interface RuntimeRegistry {
  modules: Record<string, Record<string, unknown>>;
  schema?: unknown;
  components?: Record<string, ComponentDefinitionInput>;
  httpRouters?: unknown[];
  crons?: unknown;
  prefix?: string;
}

/** startRuntimeServer() 的配置。 */
export interface RuntimeServerOptions {
  /** 项目注册表（模块、schema、组件、crons、httpRouters）。 */
  registry: RuntimeRegistry;
  /** 监听地址，例如 `127.0.0.1` 或 `0.0.0.0`。 */
  host: string;
  /** 监听端口；传 0 时由系统分配，onListening 返回实际端口。 */
  port: number;
  /** 挂载前缀，需已规范化为 `/xxx` 或空字符串。 */
  prefix: string;
  /** 管理 token；配置后管理接口和内部调用需要 Authorization。 */
  adminToken?: string;
  /** 对外暴露的部署地址（例如 https://example.com）；写入 Engine 用于校验。 */
  deploymentUrl?: string;
  /** SQLite 文件绝对路径，或 `:memory:`。 */
  dbPath: string;
  /** 文件存储目录绝对路径；省略且使用内存库时会创建临时目录并在关闭时清理。 */
  storageDirectory?: string;
  /**
   * 是否开发模式：为 true 时按请求来源计算 `local`（仅本机 / 托管 Dashboard
   * 或同源页面可免 token 访问管理接口）；生产构建传 false。
   */
  dev: boolean;
  /** 服务已开始监听后回调；dev 用来写 .vultro/agent/status.json。 */
  onListening?: (info: { url: string; host: string; port: number }) => void;
  /** 开始关闭或启动失败时回调；dev 用来把状态标记为 stopped。 */
  onStopping?: () => void;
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

/** 对监听地址做展示用规范化：通配地址换成对应的回环地址。 */
function displayHost(host: string): string {
  if (host === "0.0.0.0") return "127.0.0.1";
  if (host === "::" || host === "[::]") return "[::1]";
  if (host.includes(":") && !host.startsWith("[")) return `[${host}]`;
  return host;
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

/** 本地文件存储 KV：元数据存 SQLite，文件内容存 dbPath 同级的 .files 目录。 */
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

  // 旧版本把文件内容直接存在 _vultro_kv 表里，启动时顺手迁移到文件目录。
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

/**
 * 启动实际的 Bun.serve 服务；返回的 Promise 在收到退出信号并清理完成后 resolve。
 *
 * 若启动阶段抛错，会关闭已打开的数据库、清理临时目录并重新抛出异常。
 */
export async function startRuntimeServer(
  options: RuntimeServerOptions,
): Promise<void> {
  const {
    registry,
    host,
    port,
    prefix,
    adminToken,
    deploymentUrl,
    dbPath,
    dev,
  } = options;

  if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });

  const db = new Database(dbPath);
  let temporaryStorage: string | undefined;
  let closing = false;
  const sockets = new Map<
    object,
    { sync: SyncEngine; connection: SyncConnection }
  >();

  const notifyStopping = () => {
    try {
      options.onStopping?.();
    } catch {
      // 状态回调失败不能阻断 server / 数据库关闭。
    }
  };

  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.run("PRAGMA journal_mode = WAL");
    if (!options.storageDirectory && dbPath === ":memory:") {
      temporaryStorage = await mkdtemp(join(tmpdir(), "vultro-dev-storage-"));
    }
    const storageDirectory =
      options.storageDirectory ?? temporaryStorage ?? `${dbPath}.files`;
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
        // 生产构建不信任任何来源；开发模式按真实 socket IP + Origin 判断。
        const local = dev
          ? isLocalDevRequest(request, bunServer.requestIP(request)?.address)
          : false;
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

    const actualPort = server.port ?? port;
    const url = `http://${displayHost(host)}:${actualPort}${prefix}`.replace(
      /\/+$/,
      "",
    );
    options.onListening?.({ url, host, port: actualPort });

    await new Promise<void>((resolveDone) => {
      const close = async (): Promise<void> => {
        if (closing) return;
        closing = true;
        notifyStopping();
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
    notifyStopping();
    db.close();
    if (temporaryStorage) {
      await rm(temporaryStorage, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
    throw error;
  }
}
