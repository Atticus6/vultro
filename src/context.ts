/**
 * ============================================================================
 * 函数上下文（ctx）与文件存储
 * ============================================================================
 *
 * 官方 Convex 的 handler 会拿到一个 ctx，最常用的是：
 *
 * - `ctx.db`：数据库（query 只读，mutation 可写）；
 * - `ctx.auth.getUserIdentity()`：当前用户身份；
 * - `ctx.storage`：文件上传 / 下载；
 * - `ctx.scheduler`：延迟任务；
 * - `ctx.runQuery` / `ctx.runMutation`：action 里调用其它函数。
 *
 * 文件字节放在 KV（unstorage）里，key 形如
 * `storage/objects/<id>` / `storage/meta/<id>`，平台驱动由 Nitro 选择。
 */

import { randomBytes } from "node:crypto";
import {
  parseFunctionHandle,
  resolveComponentReference,
} from "./function-handles.ts";
import type { DatabaseReader, DatabaseWriter } from "./database.ts";

/**
 * 最小 KV 接口。
 *
 * 与 unstorage 的 `Storage` 结构兼容（`useKV()` 的返回值可以直接传入），
 * 测试里也可以用内存实现。
 */
export interface KeyValueStore {
  getItem(key: string): Promise<unknown>;
  setItem(key: string, value: unknown): Promise<void>;
  removeItem(key: string): Promise<void>;
  getItemRaw?(key: string): Promise<Uint8Array | string | null>;
  setItemRaw?(key: string, value: Uint8Array): Promise<void>;
  /** 列出某个前缀下的 key（unstorage 的 `getKeys`）；用于文件列表 / 计数。 */
  getKeys?(base?: string): Promise<string[]>;
  /** 批量读取 JSON 值；托管 Storage Gateway 用一次 RPC 返回 metadata。 */
  getItems?(keys: string[]): Promise<unknown[]>;
}

/** 文件元信息。 */
export interface StorageMetadata {
  storageId: string;
  size: number;
  contentType?: string;
  createdAt: number;
}

/** 文件列表中的一项（dashboard 的 fileStorageV2 需要）。 */
export interface StorageFileEntry extends StorageMetadata {
  /** dashboard 把文件当作文档展示，沿用 `_id` / `_creationTime` 命名。 */
  _id: string;
  _creationTime: number;
  url: string | null;
}

/** 文件列表结果。 */
export interface StorageListResult {
  files: StorageFileEntry[];
  total: number;
  limit: number;
  offset: number;
}

/** 函数里 `ctx.storage` 的形状。 */
export interface StorageApi {
  generateUploadUrl(): Promise<string>;
  getUrl(storageId: string): Promise<string | null>;
  get(storageId: string): Promise<Blob | null>;
  getMetadata(storageId: string): Promise<StorageMetadata | null>;
  store(
    value: Blob | Uint8Array,
    options?: { contentType?: string },
  ): Promise<string>;
  /** 删除；返回是否真的存在过（批量删除时用于统计 missing）。 */
  delete(storageId: string): Promise<boolean>;
  /** 按创建时间倒序列出文件。 */
  list(options?: {
    limit?: number;
    offset?: number;
  }): Promise<StorageListResult>;
  /** 文件总数。 */
  count(): Promise<number>;
}

/** `ctx.scheduler` 的形状。 */
export interface SchedulerApi {
  runAfter(
    delayMs: number,
    reference: FunctionReferenceLike,
    args?: Record<string, unknown>,
  ): Promise<string>;
  runAt(
    timestamp: number,
    reference: FunctionReferenceLike,
    args?: Record<string, unknown>,
  ): Promise<string>;
  cancel(jobId: string): Promise<void>;
}

/** 拆解后的函数引用：函数路径 + 可选的组件路径。 */
export interface ResolvedFunctionReference {
  /** 函数路径，例如 `messages:list`。 */
  path: string;
  /** 组件路径，例如 `counter` / `counter.notes`；根应用为 `undefined`。 */
  componentPath?: string;
}

/**
 * 函数引用。
 *
 * 根应用的生成值是字符串（与 Convex 的 `"module:export"` 一致）；组件的生成值
 * 是带 `__componentPath` 的对象，也可以手动写成对象形式。
 */
export type FunctionReferenceLike =
  string | { __convexFunctionPath?: string; __componentPath?: string };

/** 把函数引用拆成 `{ path, componentPath }`。 */
export function resolveFunctionReference(
  reference: FunctionReferenceLike,
): ResolvedFunctionReference {
  if (typeof reference === "string" && reference.length > 0) {
    return (
      parseFunctionHandle(reference) ??
      resolveComponentReference(reference) ?? { path: reference }
    );
  }
  if (reference && typeof reference === "object") {
    const path = reference.__convexFunctionPath;
    if (typeof path === "string" && path.length > 0) {
      return {
        path,
        ...(reference.__componentPath
          ? { componentPath: reference.__componentPath }
          : {}),
      };
    }
    const componentRef = (reference as Record<PropertyKey, unknown>)[
      Symbol.for("toReferencePath")
    ];
    if (typeof componentRef === "string") {
      const resolved = resolveComponentReference(componentRef);
      if (resolved) return resolved;
    }
    // 官方 `makeFunctionReference()` 只带 `Symbol.for("functionName")`，
    // 业务代码里两种引用都可能出现，这里都认。
    const official = (reference as Record<PropertyKey, unknown>)[
      Symbol.for("functionName")
    ];
    if (typeof official === "string" && official.length > 0) {
      return { path: official };
    }
  }
  throw new Error(
    'Invalid function reference; pass a path like "messages:list"',
  );
}

/** 只取函数路径（忽略组件路径）。 */
export function resolveFunctionPath(reference: FunctionReferenceLike): string {
  return resolveFunctionReference(reference).path;
}

/** 生成随机 token。 */
function randomToken(): string {
  const bytes = randomBytes(18);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 基于 KV 的文件存储实现。 */
export class StorageService implements StorageApi {
  private readonly kv: KeyValueStore;
  private readonly options: { deploymentUrl?: string; prefix?: string };

  constructor(
    kv: KeyValueStore,
    options: { deploymentUrl?: string; prefix?: string } = {},
  ) {
    this.kv = kv;
    this.options = options;
  }

  /** 生成上传 URL（带一次性 token，15 分钟内有效）。 */
  async generateUploadUrl(): Promise<string> {
    const token = randomToken();
    await this.kv.setItem(`storage/uploads/${token}`, {
      expiresAt: Date.now() + 15 * 60 * 1000,
    });
    return `${this.baseUrl()}/_storage/upload?token=${token}`;
  }

  /** 下载 URL；相对路径在未配置 deploymentUrl 时也可用。 */
  async getUrl(storageId: string): Promise<string | null> {
    if (!storageId) return null;
    return `${this.baseUrl()}/_storage/file/${encodeURIComponent(storageId)}`;
  }

  /** 读取文件内容。 */
  async get(storageId: string): Promise<Blob | null> {
    const meta = await this.getMetadata(storageId);
    if (!meta) return null;
    const bytes = await this.readBytes(storageId);
    if (!bytes) return null;
    // 复制到独立的 ArrayBuffer，避免 SharedArrayBuffer / 视图偏移带来的类型问题。
    const buffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    return new Blob(
      [buffer],
      meta.contentType ? { type: meta.contentType } : {},
    );
  }

  /** 读取元信息。 */
  async getMetadata(storageId: string): Promise<StorageMetadata | null> {
    const meta = (await this.kv.getItem(
      `storage/meta/${storageId}`,
    )) as StorageMetadata | null;
    return meta ?? null;
  }

  /** 直接保存字节。 */
  async store(
    value: Blob | Uint8Array,
    options: { contentType?: string } = {},
  ): Promise<string> {
    const bytes =
      value instanceof Uint8Array
        ? value
        : new Uint8Array(await value.arrayBuffer());
    const storageId = randomToken();
    const contentType =
      options.contentType ??
      (value instanceof Blob && value.type ? value.type : undefined);
    await this.writeBytes(storageId, bytes);
    await this.kv.setItem(`storage/meta/${storageId}`, {
      storageId,
      size: bytes.byteLength,
      ...(contentType ? { contentType } : {}),
      createdAt: Date.now(),
    } satisfies StorageMetadata);
    return storageId;
  }

  /** 删除文件与元信息；返回是否真的存在过。 */
  async delete(storageId: string): Promise<boolean> {
    const existed = (await this.getMetadata(storageId)) !== null;
    await this.kv.removeItem(`storage/objects/${storageId}`);
    await this.kv.removeItem(`storage/meta/${storageId}`);
    return existed;
  }

  /** 列出全部文件 ID；驱动不支持 `getKeys` 时返回空列表。 */
  private async fileIds(): Promise<string[]> {
    if (!this.kv.getKeys) return [];
    const prefix = "storage/meta/";
    const keys = await this.kv.getKeys(prefix);
    return keys
      .map((key) => (key.startsWith(prefix) ? key.slice(prefix.length) : key))
      .filter(Boolean);
  }

  /** 文件总数。 */
  async count(): Promise<number> {
    return (await this.fileIds()).length;
  }

  /** 按创建时间倒序列出文件。 */
  async list(
    options: { limit?: number; offset?: number } = {},
  ): Promise<StorageListResult> {
    const limit = Math.max(1, Math.min(Number(options.limit ?? 50), 200));
    const offset = Math.max(0, Number(options.offset ?? 0));
    const ids = await this.fileIds();
    const metaKeys = ids.map((id) => `storage/meta/${id}`);
    const values = this.kv.getItems
      ? await this.kv.getItems(metaKeys)
      : await Promise.all(metaKeys.map((key) => this.kv.getItem(key)));
    const metadata = values.filter(
      (meta): meta is StorageMetadata =>
        meta !== null && typeof meta === "object",
    );
    metadata.sort(
      (a, b) =>
        b.createdAt - a.createdAt || a.storageId.localeCompare(b.storageId),
    );
    const page = metadata.slice(offset, offset + limit);
    return {
      files: page.map((meta) => ({
        ...meta,
        _id: meta.storageId,
        _creationTime: meta.createdAt,
        url: `${this.baseUrl()}/_storage/file/${encodeURIComponent(meta.storageId)}`,
      })),
      total: metadata.length,
      limit,
      offset,
    };
  }

  /** 读取原始字节（HTTP 下载用）。 */
  async readBytes(storageId: string): Promise<Uint8Array | null> {
    if (this.kv.getItemRaw) {
      const raw = await this.kv.getItemRaw(`storage/objects/${storageId}`);
      if (!raw) return null;
      return typeof raw === "string" ? new TextEncoder().encode(raw) : raw;
    }
    const value = await this.kv.getItem(`storage/objects/${storageId}`);
    if (!value) return null;
    if (value instanceof Uint8Array) return value;
    return new Uint8Array(value as ArrayBuffer);
  }

  /**
   * 校验并消费上传 token。
   *
   * token 一次性，成功后立即删除；过期返回 false。
   */
  async consumeUploadToken(token: string): Promise<boolean> {
    const key = `storage/uploads/${token}`;
    const record = (await this.kv.getItem(key)) as {
      expiresAt?: number;
    } | null;
    if (!record) return false;
    await this.kv.removeItem(key);
    return (
      typeof record.expiresAt === "number" && record.expiresAt > Date.now()
    );
  }

  private async writeBytes(
    storageId: string,
    bytes: Uint8Array,
  ): Promise<void> {
    if (this.kv.setItemRaw) {
      await this.kv.setItemRaw(`storage/objects/${storageId}`, bytes);
      return;
    }
    await this.kv.setItem(`storage/objects/${storageId}`, bytes);
  }

  private baseUrl(): string {
    const base = (this.options.deploymentUrl ?? "").replace(/\/+$/, "");
    const prefix = this.options.prefix ?? "";
    return `${base}${prefix}`;
  }
}

/** 查询上下文。 */
export interface QueryContext {
  db: DatabaseReader;
  auth: { getUserIdentity(): Promise<unknown | null> };
  storage: StorageApi;
  /** 在与当前调用相同的只读视图中调用另一个查询。 */
  runQuery?: ActionContext["runQuery"];
}

/** mutation 上下文。 */
export interface MutationContext extends QueryContext {
  db: DatabaseWriter;
  scheduler: SchedulerApi;
  /** 调用子 mutation，成功时合并进当前事务。 */
  runMutation?: ActionContext["runMutation"];
}

/** action 上下文。 */
export interface ActionContext {
  auth: { getUserIdentity(): Promise<unknown | null> };
  storage: StorageApi;
  scheduler: SchedulerApi;
  runQuery(
    reference: FunctionReferenceLike,
    args?: Record<string, unknown>,
  ): Promise<unknown>;
  runMutation(
    reference: FunctionReferenceLike,
    args?: Record<string, unknown>,
  ): Promise<unknown>;
  runAction(
    reference: FunctionReferenceLike,
    args?: Record<string, unknown>,
  ): Promise<unknown>;
  /** 与官方一致：action 里可以直接 fetch。 */
  fetch: typeof globalThis.fetch;
}

/**
 * HTTP action 上下文。
 *
 * 与 action 相同（隔离事务、可以调用 query / mutation / action、读写文件、
 * 使用 scheduler）；单独起名字是为了让 `convex/http.ts` 里的 handler 类型更
 * 直观，也方便以后给 HTTP action 增加 request 级能力。
 */
export type HttpActionContext = ActionContext;

/** 组装 query 上下文。 */
export function createQueryContext(options: {
  db: DatabaseReader;
  identity?: unknown;
  storage: StorageApi;
  runQuery?: ActionContext["runQuery"];
}): QueryContext {
  return {
    db: options.db,
    auth: {
      async getUserIdentity() {
        return options.identity ?? null;
      },
    },
    storage: options.storage,
    runQuery: options.runQuery,
  };
}

/** 组装 mutation 上下文。 */
export function createMutationContext(options: {
  db: DatabaseWriter;
  identity?: unknown;
  storage: StorageApi;
  scheduler: SchedulerApi;
  runQuery?: ActionContext["runQuery"];
  runMutation?: ActionContext["runMutation"];
}): MutationContext {
  return {
    ...createQueryContext(options),
    db: options.db,
    scheduler: options.scheduler,
    runMutation: options.runMutation,
  };
}

/** 组装 action 上下文。 */
export function createActionContext(options: {
  identity?: unknown;
  storage: StorageApi;
  scheduler: SchedulerApi;
  runQuery: ActionContext["runQuery"];
  runMutation: ActionContext["runMutation"];
  runAction: ActionContext["runAction"];
}): ActionContext {
  return {
    auth: {
      async getUserIdentity() {
        return options.identity ?? null;
      },
    },
    storage: options.storage,
    scheduler: options.scheduler,
    runQuery: options.runQuery,
    runMutation: options.runMutation,
    runAction: options.runAction,
    fetch: globalThis.fetch.bind(globalThis),
  };
}
