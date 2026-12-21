/**
 * 独立后端运行的公共装配逻辑（Bun / Node 共用）。
 *
 * 平台适配器（server-runtime.ts / server-runtime-node.ts）负责打开 SQLite、
 * 监听 HTTP 端口和接管 WebSocket；这里负责：
 * - 基于 Core 的 SqlDatabase 装配 Engine / SyncEngine / HTTP handler；
 * - 把本地文件存储元数据写入 SQLite、文件内容写入 `<dbPath>.files`；
 * - 统一的本地来源判断、错误响应和启动参数类型。
 */
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createHttpHandler,
  Engine,
  SyncEngine,
  type ComponentDefinitionInput,
  type KeyValueStore,
  type SqlDatabase,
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

/** 启动独立后端服务的配置。 */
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
  /** 开始关闭或启动失败时回调；dev 用来说明状态变为 stopped。 */
  onStopping?: () => void;
}

/** 装配完成的后端核心组件。 */
export interface RuntimeComponents {
  engine: Engine;
  sync: SyncEngine;
  http: ReturnType<typeof createHttpHandler>;
  syncPathPattern: RegExp;
  /** 关闭 SyncEngine / Engine，并清理仅用于内存数据库的临时存储目录。 */
  closeShared(): Promise<void>;
}

const DEV_DASHBOARD_ORIGIN = "https://dashboard-embedded.vultro.app";

/** 判断地址是否是回环地址（兼容 IPv4-mapped IPv6）。 */
export function isLoopbackIP(address: string | undefined): boolean {
  const ip = address?.toLowerCase().replace(/^::ffff:/, "");
  return Boolean(ip && /^(?:127(?:\.\d{1,3}){3}|::1)$/.test(ip));
}

/** 判断 URL 是否指向本机。 */
export function isLoopbackURL(url: URL | null): boolean {
  return Boolean(url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
}

/** 仅开发模式接纳本机 / 托管 Dashboard 来源，避免外部网页随意调用本地接口。 */
export function isLocalDevRequest(
  request: Request,
  address: string | undefined,
): boolean {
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

/** 对监听地址做展示用规范化：通配地址换成对应的回环地址。 */
export function displayHost(host: string): string {
  if (host === "0.0.0.0") return "127.0.0.1";
  if (host === "::" || host === "[::]") return "[::1]";
  if (host.includes(":") && !host.startsWith("[")) return `[${host}]`;
  return host;
}

/** 构造 WebSocket 同步路由匹配正则（含挂载前缀）。 */
export function createSyncPathPattern(prefix: string): RegExp {
  return new RegExp(
    `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/api/[^/]+/sync/?$`,
  );
}

/** 本地文件存储 KV：元数据存 SQLite，文件内容存 dbPath 同级的 .files 目录。 */
async function createStorageKv(
  database: SqlDatabase,
  directory: string,
): Promise<KeyValueStore> {
  await mkdir(directory, { recursive: true });
  await database.exec(
    "CREATE TABLE IF NOT EXISTS _vultro_kv (key TEXT PRIMARY KEY, value BLOB NOT NULL)",
  );

  async function readRow(key: string): Promise<string | null> {
    const row = await database
      .prepare("SELECT value FROM _vultro_kv WHERE key = ?")
      .bind(key)
      .get<{ value: string | Uint8Array }>();
    if (!row) return null;
    return typeof row.value === "string"
      ? row.value
      : new TextDecoder().decode(row.value);
  }

  async function writeRow(key: string, value: string): Promise<void> {
    await database
      .prepare("INSERT OR REPLACE INTO _vultro_kv (key, value) VALUES (?, ?)")
      .bind(key, value)
      .run();
  }

  async function removeRow(key: string): Promise<void> {
    await database.prepare("DELETE FROM _vultro_kv WHERE key = ?").bind(key).run();
  }

  async function listKeys(prefix: string): Promise<string[]> {
    const rows = await database
      .prepare("SELECT key FROM _vultro_kv WHERE instr(key, ?) = 1")
      .bind(prefix)
      .all<{ key: string }>();
    return rows.map((row) => row.key);
  }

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
  const legacyRows = await database
    .prepare(
      "SELECT key, value FROM _vultro_kv WHERE key GLOB 'storage/objects/*' ORDER BY key",
    )
    .bind()
    .all<{ key: string; value: string | Uint8Array }>();
  for (const row of legacyRows) {
    const bytes =
      typeof row.value === "string" ? new TextEncoder().encode(row.value) : row.value;
    await writeObject(row.key, bytes);
    await removeRow(row.key);
  }

  return {
    async getItem(key) {
      const value = await readRow(key);
      return value === null ? null : JSON.parse(value);
    },
    async setItem(key, value) {
      await writeRow(key, JSON.stringify(value ?? null));
    },
    async removeItem(key) {
      if (key.startsWith(objectPrefix)) {
        const path = objectPath(key);
        if (path) await rm(path, { force: true });
        return;
      }
      await removeRow(key);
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
      return listKeys(prefix ?? "");
    },
  };
}

/**
 * 用已经打开的 SqlDatabase 装配 Engine、SyncEngine 和 HTTP handler。
 *
 * 如果装配中途失败，会清理可能创建的临时存储目录；数据库本身由调用方
 * 的适配器负责关闭。
 */
export async function createRuntimeComponents(
  options: RuntimeServerOptions,
  database: SqlDatabase,
): Promise<RuntimeComponents> {
  const { registry, prefix, adminToken, deploymentUrl, dbPath } = options;
  let temporaryStorage: string | undefined;
  let engine: Engine | undefined;
  let sync: SyncEngine | undefined;
  let closed = false;

  try {
    if (!options.storageDirectory && dbPath === ":memory:") {
      temporaryStorage = await mkdtemp(join(tmpdir(), "vultro-dev-storage-"));
    }
    const storageDirectory =
      options.storageDirectory ?? temporaryStorage ?? `${dbPath}.files`;
    const kv = await createStorageKv(database, storageDirectory);
    engine = await Engine.create({
      prefix,
      ...(registry.schema !== undefined ? { schema: registry.schema } : {}),
      modules: registry.modules,
      ...(registry.components ? { components: registry.components } : {}),
      httpRouters: registry.httpRouters ?? [],
      ...(registry.crons !== undefined ? { crons: registry.crons } : {}),
      database,
      kv,
      ...(deploymentUrl ? { deploymentUrl } : {}),
      ...(adminToken ? { adminToken } : {}),
    });
    sync = new SyncEngine({
      engine,
      ...(adminToken ? { adminToken } : {}),
    });
    return {
      engine,
      sync,
      http: createHttpHandler(engine),
      syncPathPattern: createSyncPathPattern(prefix),
      async closeShared() {
        if (closed) return;
        closed = true;
        sync?.close();
        engine?.close();
        if (temporaryStorage) {
          await rm(temporaryStorage, { recursive: true, force: true }).catch(
            () => undefined,
          );
        }
      },
    };
  } catch (error) {
    sync?.close();
    engine?.close();
    if (temporaryStorage) {
      await rm(temporaryStorage, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
    throw error;
  }
}

/** 调用 Core 的 HTTP handler，并把未捕获异常转成统一的 JSON 500 响应。 */
export async function handleRuntimeHttp(
  components: RuntimeComponents,
  request: Request,
  local: boolean,
): Promise<Response> {
  try {
    return await components.http(request, { local });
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
}
