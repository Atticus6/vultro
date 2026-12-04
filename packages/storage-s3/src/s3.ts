/**
 * ============================================================================
 * S3 存储后端（`@vultro/storage-s3`，Bun 原生实现）
 * ============================================================================
 *
 * 直接使用 Bun 内置的 `Bun.S3Client`，不再手写 SigV4：
 *
 * - 签名、重试、分片、并发全部由 Bun 的原生实现负责；
 * - 支持 AWS S3 以及 MinIO / Cloudflare R2 的 S3 网关等兼容服务；
 * - 零额外依赖（不需要 `@aws-sdk/*`）。
 *
 * 配置里可以写：
 *
 * ```ts
 * import { s3Storage } from "@vultro/storage-s3";
 * export default defineConfig({ storage: s3Storage() });
 * ```
 *
 * 凭据通过 env（`S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY`）读取，不写进
 * 配置文件。`Bun.S3Client` 只存在于 Bun 进程；Cloudflare Worker 请使用
 * `@vultro/storage-r2`。
 */

import {
  createStorageFromContext,
  type BlobStore,
  type BlobStoreObject,
  type BlobStorePutOptions,
  type StorageBackend,
  type StorageFactory,
} from "@vultro/core/storage";

/**
 * `Bun.S3Client` 的最小结构化类型。
 *
 * 只声明本适配器用到的方法，避免直接依赖 `bun-types` 的完整定义——
 * 这样即使 Bun 升级调整了类型签名，这里也不会跟着碎掉。
 */
interface S3ClientLike {
  write(
    path: string,
    data: Uint8Array | ArrayBuffer | string | Blob,
    options?: Record<string, unknown>,
  ): Promise<number>;
  file(path: string, options?: Record<string, unknown>): S3FileLike;
  delete(path: string, options?: Record<string, unknown>): Promise<void>;
  stat(path: string, options?: Record<string, unknown>): Promise<S3StatsLike>;
  exists(path: string, options?: Record<string, unknown>): Promise<boolean>;
}

/** `Bun.S3Client` 返回的 `S3File` 中我们用到的那部分。 */
interface S3FileLike {
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  type?: string;
  exists(): Promise<boolean>;
  delete(): Promise<void>;
}

/** `stat()` 的返回形状。 */
interface S3StatsLike {
  size: number;
  type?: string;
}

/** `Bun.S3Client` 构造函数的形状。 */
type S3ClientConstructor = new (options?: Record<string, unknown>) => S3ClientLike;

/**
 * S3（及兼容实现，如 MinIO / R2 的 S3 网关）的配置。
 *
 * 字段名与 `Bun.S3Client` 的选项保持一致，方便对照官方文档；`prefix` 是本
 * 适配器额外加的概念（同一 bucket 放多个 deployment）。
 */
export interface S3BlobStoreOptions {
  /** bucket 名称。 */
  bucket: string;
  /**
   * 区域，例如 `us-east-1`。
   *
   * MinIO 等私有部署通常用 `us-east-1` 占位——多数实现不校验这个值，
   * 但签名算法需要它。
   */
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /**
   * 自定义 endpoint，例如 `https://s3.us-east-1.amazonaws.com` 或
   * `http://127.0.0.1:9000`（MinIO）。省略时 `Bun.S3Client` 会按 AWS
   * 官方域名拼接。
   */
  endpoint?: string;
  /** 对象 key 前缀，便于同一 bucket 放多个 deployment。 */
  prefix?: string;
  /** 临时凭据的 session token。 */
  sessionToken?: string;
}

/**
 * 创建基于 `Bun.S3Client` 的字节后端。
 *
 * 所有对象操作都交给 Bun 原生实现；这里只做两件事：
 * 1. 把逻辑 key（`objects/<id>`）加上配置的前缀；
 * 2. 把 `S3File` 的形状适配成 `BlobStore` 的 `{ bytes, contentType }`。
 *
 * ```ts
 * const blobs = createS3BlobStore({
 *   bucket: "my-bucket",
 *   region: "us-east-1",
 *   accessKeyId: process.env.S3_ACCESS_KEY_ID!,
 *   secretAccessKey: process.env.S3_SECRET_ACCESS_KEY!,
 * });
 * await createBunRuntime({ modules, dataDir: ".vultro", blobs });
 * ```
 */
export function createS3BlobStore(options: S3BlobStoreOptions): BlobStore {
  const S3Client = (globalThis as { Bun?: { S3Client?: S3ClientConstructor } }).Bun
    ?.S3Client;
  if (!S3Client) {
    // 明确报错而不是静默降级：用户既然配了 S3，就希望文件真的进 S3。
    throw new Error(
      "Bun.S3Client is not available in this runtime; @vultro/runtime-bun 的 S3 适配器需要 Bun",
    );
  }

  const prefix = options.prefix?.replace(/^\/+|\/+$/g, "");
  /** 逻辑 key → bucket 内的实际 key。 */
  const keyOf = (key: string) => (prefix ? `${prefix}/${key}` : key);

  // 凭据在构造时交给 Bun，后续每次调用不再重复传。
  const client = new S3Client({
    bucket: options.bucket,
    region: options.region,
    accessKeyId: options.accessKeyId,
    secretAccessKey: options.secretAccessKey,
    ...(options.endpoint ? { endpoint: options.endpoint } : {}),
    ...(options.sessionToken ? { sessionToken: options.sessionToken } : {}),
  });

  return {
    kind: "s3",
    async put(key, bytes, putOptions: BlobStorePutOptions = {}) {
      await client.write(keyOf(key), bytes, {
        ...(putOptions.contentType ? { type: putOptions.contentType } : {}),
      });
    },
    async get(key): Promise<BlobStoreObject | null> {
      const target = keyOf(key);
      const file = client.file(target);
      // 先判存在：`arrayBuffer()` 在对象缺失时会抛错，而我们希望把
      // 「不存在」表达成 null，让 StorageService 回退到 SQLite 副本。
      if (!(await file.exists())) return null;
      const bytes = new Uint8Array(await file.arrayBuffer());
      // `S3File.type` 是惰性的，永远是空字符串（不会发请求），所以 MIME
      // 类型要从 `stat()` 的响应头里取。
      const stats = await client.stat(target);
      return {
        bytes,
        ...(stats.type && stats.type !== "application/octet-stream"
          ? { contentType: stats.type }
          : {}),
      };
    },
    async delete(key) {
      // Bun 的 delete 对不存在的对象不报错，语义与 S3 一致（幂等）。
      await client.delete(keyOf(key));
    },
    async head(key) {
      const target = keyOf(key);
      if (!(await client.exists(target))) return null;
      const stats = await client.stat(target);
      return {
        size: stats.size,
        ...(stats.type && stats.type !== "application/octet-stream"
          ? { contentType: stats.type }
          : {}),
      };
    },
  };
}

/** 创建 S3 Storage 工厂的选项；未提供的字段从 env 读取。 */
export interface CreateS3StorageOptions {
  bucket?: string;
  region?: string;
  endpoint?: string;
  prefix?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  /** 读取凭据的环境变量名；默认 `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY`。 */
  accessKeyEnv?: string;
  secretKeyEnv?: string;
}

/** 从 StorageContext.env 或 Bun / Node 的 process.env 读取配置。 */
function readEnv(
  context: { env: Record<string, unknown> },
  key: string,
): string | undefined {
  const value = context.env[key];
  if (typeof value === "string" && value) return value;
  const processEnv = (
    globalThis as { process?: { env?: Record<string, string | undefined> } }
  ).process?.env;
  const fallback = processEnv?.[key];
  return typeof fallback === "string" && fallback ? fallback : undefined;
}

/**
 * 创建 S3 Storage 工厂。
 *
 * 配置优先取 `options`，其次取 `context.env`，最后取 `process.env`。缺少
 * bucket / region / 凭据时直接抛错，避免把文件静默写进 SQLite 副本。
 */
export function createS3Storage(options: CreateS3StorageOptions = {}): StorageFactory {
  return (context) => {
    const bucket = options.bucket ?? readEnv(context, "S3_BUCKET");
    const region = options.region ?? readEnv(context, "S3_REGION") ?? "us-east-1";
    const accessKeyId =
      options.accessKeyId ?? readEnv(context, options.accessKeyEnv ?? "S3_ACCESS_KEY_ID");
    const secretAccessKey =
      options.secretAccessKey ??
      readEnv(context, options.secretKeyEnv ?? "S3_SECRET_ACCESS_KEY");
    if (!bucket || !accessKeyId || !secretAccessKey) {
      throw new Error(
        "S3 storage requires bucket, accessKeyId and secretAccessKey " +
          "(pass options or set S3_BUCKET / S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY)",
      );
    }
    const blobs = createS3BlobStore({
      bucket,
      region,
      accessKeyId,
      secretAccessKey,
      ...(options.endpoint ? { endpoint: options.endpoint } : {}),
      ...(options.prefix ? { prefix: options.prefix } : {}),
      ...(options.sessionToken ? { sessionToken: options.sessionToken } : {}),
    });
    return createStorageFromContext(context, blobs);
  };
}

/** 配置层选择器：`storage: s3Storage()`。 */
export function s3Storage(options: CreateS3StorageOptions = {}): StorageBackend {
  return {
    name: "s3",
    runtimes: ["bun", "node"],
    module: "@vultro/storage-s3",
    exportName: "createS3Storage",
    options: {
      ...(options.bucket ? { bucket: options.bucket } : {}),
      ...(options.region ? { region: options.region } : {}),
      ...(options.endpoint ? { endpoint: options.endpoint } : {}),
      ...(options.prefix ? { prefix: options.prefix } : {}),
      ...(options.accessKeyEnv ? { accessKeyEnv: options.accessKeyEnv } : {}),
      ...(options.secretKeyEnv ? { secretKeyEnv: options.secretKeyEnv } : {}),
    },
    create: (runtime) => {
      if (runtime !== "bun" && runtime !== "node") {
        throw new Error(`s3Storage only supports bun/node, got `);
      }
      return createS3Storage(options);
    },
  };
}
