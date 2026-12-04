import type { BlobStore } from "./blob-store.ts";
import type { StorageD1DatabaseLike } from "./d1.ts";
import { D1StoragePersistence } from "./d1-persistence.ts";
import {
  StorageService,
  type Storage,
  type StoragePersistence,
  type StorageSql,
} from "./storage.ts";

/**
 * ============================================================================
 * Storage 工厂与解析上下文
 * ============================================================================
 *
 * Runtime 的每个 namespace（app / 组件）都需要独立的 Storage 实例。存储后端
 * 包（`@vultro/storage-r2` / `-local` / `-s3`）只导出一个工厂：
 *
 * ```ts
 * const storage = createR2Storage({ binding: "VULTRO_R2" });
 * // storage(ctx) => Storage
 * ```
 *
 * `ctx` 由 Runtime 提供，包含当前 namespace、SQL 执行器、D1 绑定和 Worker
 * env。这样同一个工厂既能服务 DO SQLite，也能服务 D1 / 原生 SQLite，而不需要
 * 后端包知道运行时的装配细节。
 */

/** Runtime 解析 Storage 时提供的上下文。 */
export interface StorageContext {
  /** 同步 SQL（DO SQLite / bun:sqlite / node:sqlite）。 */
  sql?: StorageSql;
  /** 异步 SQL（D1 / Bun / Node 适配器）；提供后优先于 `sql`。 */
  d1?: StorageD1DatabaseLike;
  /** Worker env / 进程环境；R2 / S3 等后端从这里取绑定和凭据。 */
  env: Record<string, unknown>;
  /** 当前 namespace；空字符串表示 app。 */
  namespace: string;
  /** deployment 的公开地址。 */
  deploymentUrl?: string;
  /** 路由前缀（`v1` / `/v1`）。 */
  prefix?: string;
}

/** 按上下文创建 Storage 的工厂；Runtime 只依赖这个签名。 */
export type StorageFactory = (context: StorageContext) => Storage;

/** 支持 Storage 后端的运行时。 */
export type StorageRuntime = "cloudflare" | "cloud" | "bun" | "node";

/**
 * 配置层对存储后端的选择器。
 *
 * `vultro.config.ts` 只保存可序列化的模块名 + 导出名 + 选项；生成的入口
 * （CF / Bun / Node）据此 import 对应包并调用工厂。这样配置里可以写
 * `storage: s3Storage()`，而 runtime 不需要静态依赖所有后端。
 *
 * `runtimes` 用于启动 / 打包期的配置校验：例如 `local` 依赖 `node:fs`，
 * 在 Cloudflare 上必须在 `resolveVultroConfig()` 阶段直接报错，而不是等
 * 请求进来才失败。
 */
export interface StorageBackend {
  /** 后端名称（`r2` / `s3` / `local`），用于校验与日志。 */
  readonly name: string;
  /** 支持该后端的运行时列表。 */
  readonly runtimes: readonly StorageRuntime[];
  /** 导出工厂的包名。 */
  readonly module: string;
  /** 工厂导出名。 */
  readonly exportName: string;
  /** 可序列化选项；凭据必须通过 env 读取，不能写进配置。 */
  readonly options?: Record<string, unknown>;
  /**
   * 使用当前选项创建 Storage 工厂。
   *
   * 第一个参数是当前运行时，便于后端针对平台做校验；生成的入口则用
   * module + exportName + options 重建同样的工厂。
   */
  create(runtime: StorageRuntime): StorageFactory;
}

/** `createStorageFactory` 的选项。 */
export interface StorageFactoryOptions {
  /** 同步 SQL 执行器；与 `persistence` 二选一。 */
  sql?: StorageSql;
  /** 按 namespace 创建异步持久化；D1 / Bun / Node 使用。 */
  persistence?: (namespace: string) => StoragePersistence;
  /** 文件字节后端。 */
  blobs?: BlobStore;
  /** deployment 的公开地址。 */
  deploymentUrl?: string;
  /** 路由前缀（`v1` / `/v1`）。 */
  prefix?: string;
}

/** 用上下文里的 SQL / D1 构造 StorageService；后端包只负责选择 `blobs`。 */
export function createStorageFromContext(
  context: StorageContext,
  blobs?: BlobStore,
): Storage {
  if (!context.d1 && !context.sql) {
    throw new Error(
      "Storage backend requires a SQL or D1 database from the runtime context",
    );
  }
  return new StorageService({
    ...(context.d1
      ? {
          persistence: new D1StoragePersistence(context.d1, context.namespace),
        }
      : { sql: context.sql! }),
    ...(blobs ? { blobs } : {}),
    ...(context.deploymentUrl ? { deploymentUrl: context.deploymentUrl } : {}),
    ...(context.prefix ? { prefix: context.prefix } : {}),
    namespace: context.namespace,
  });
}

/**
 * 创建通用 Storage 工厂。
 *
 * 主要用于测试 / 嵌入式调用；生产后端包直接用
 * `createStorageFromContext` + 自己的 BlobStore。
 */
export function createStorageFactory(options: StorageFactoryOptions): StorageFactory {
  return (context) =>
    new StorageService({
      ...(options.sql || context.sql ? { sql: options.sql ?? context.sql } : {}),
      ...(options.persistence
        ? { persistence: options.persistence(context.namespace) }
        : {}),
      ...(options.blobs ? { blobs: options.blobs } : {}),
      ...(options.deploymentUrl || context.deploymentUrl
        ? { deploymentUrl: options.deploymentUrl ?? context.deploymentUrl }
        : {}),
      ...(options.prefix || context.prefix
        ? { prefix: options.prefix ?? context.prefix }
        : {}),
      namespace: context.namespace,
    });
}

/** `createD1StorageFactory` 的选项。 */
export interface D1StorageFactoryOptions {
  /** 已经适配成 D1 形状的异步数据库（D1 / Bun SQL / node:sqlite 适配器）。 */
  database: StorageD1DatabaseLike;
  blobs?: BlobStore;
  deploymentUrl?: string;
  prefix?: string;
}

/**
 * 创建「异步 SQL 元数据 + 可选 BlobStore」的工厂。
 *
 * 保留给直接持有数据库连接的调用方；运行时默认工厂一般通过
 * `StorageContext.d1` 拿到同一个数据库。
 */
export function createD1StorageFactory(options: D1StorageFactoryOptions): StorageFactory {
  return createStorageFactory({
    persistence: (namespace) => new D1StoragePersistence(options.database, namespace),
    ...(options.blobs ? { blobs: options.blobs } : {}),
    ...(options.deploymentUrl ? { deploymentUrl: options.deploymentUrl } : {}),
    ...(options.prefix ? { prefix: options.prefix } : {}),
  });
}
