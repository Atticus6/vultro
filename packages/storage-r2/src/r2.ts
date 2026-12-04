import {
  createStorageFromContext,
  type BlobStore,
  type StorageBackend,
  type StorageFactory,
} from "@vultro/core/storage";

/**
 * ============================================================================
 * Cloudflare R2 存储后端（`@vultro/storage-r2`）
 * ============================================================================
 *
 * 只负责文件**字节**：把 R2 bucket 包装成 `BlobStore`，再交给
 * `createStorageFromContext` 与 DO SQLite / D1 的元数据组合。
 *
 * 配置里可以写：
 *
 * ```ts
 * import { r2Storage } from "@vultro/storage-r2";
 * export default defineConfig({ cloudflare: { storage: r2Storage() } });
 * ```
 *
 * 运行时绑定名默认 `VULTRO_R2`，前缀默认读 `VULTRO_R2_PREFIX`；bucket 不存在
 * 时回退到元数据表里的 base64 副本（本地开发零配置）。
 *
 * 约定：**key 不含前缀**。`StorageService` 只产出 `objects/<id>` 这样的逻辑
 * key，前缀由本适配器统一加。
 */

/**
 * R2 bucket 的最小结构化类型。
 *
 * 只依赖对象存储真正需要的 put/get/delete/head，不引入 workers-types，
 * 这样测试可以用内存 fake，生产直接传 `env.VULTRO_R2`。
 */
export interface R2ObjectBodyLike {
  arrayBuffer(): Promise<ArrayBuffer>;
  httpMetadata?: { contentType?: string };
  size?: number;
}

export interface R2BucketLike {
  put(
    key: string,
    value: ArrayBuffer | Uint8Array | Blob | string,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<unknown>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  delete(key: string): Promise<void>;
  head?(key: string): Promise<unknown>;
}

export interface R2StorageOptions {
  bucket: R2BucketLike;
  /** 对象 key 前缀，便于同一 bucket 放多个 deployment。 */
  prefix?: string;
}

/** 创建 R2 Storage 工厂的选项。 */
export interface CreateR2StorageOptions {
  /** 直接传入 bucket；生成入口 / 运行时默认值从 env 读取时不需要。 */
  bucket?: R2BucketLike;
  /** Worker binding 名；默认 `VULTRO_R2`。 */
  binding?: string;
  /** 对象 key 前缀；不传时读 `VULTRO_R2_PREFIX`。 */
  prefix?: string;
  /** 读取前缀的环境变量名；默认 `VULTRO_R2_PREFIX`。 */
  prefixEnv?: string;
}

/**
 * 创建 R2 Storage 工厂。
 *
 * `ctx.env` 里没有 bucket 时不报错，而是回退到 SQLite 的 base64 副本，
 * 这样本地 `vite dev` 不配置 R2 也能上传 / 下载文件。
 */
export function createR2Storage(options: CreateR2StorageOptions = {}): StorageFactory {
  const binding = options.binding ?? "VULTRO_R2";
  const prefixEnv = options.prefixEnv ?? "VULTRO_R2_PREFIX";
  return (context) => {
    const bucket = options.bucket ?? (context.env[binding] as R2BucketLike | undefined);
    const envPrefix = context.env[prefixEnv];
    const prefix =
      options.prefix ?? (typeof envPrefix === "string" ? envPrefix : undefined);
    const blobs =
      bucket && typeof bucket === "object"
        ? createR2BlobStore({ bucket, ...(prefix ? { prefix } : {}) })
        : undefined;
    return createStorageFromContext(context, blobs);
  };
}

/** 配置层选择器：`cloudflare.storage: r2Storage()`。 */
export function r2Storage(options: CreateR2StorageOptions = {}): StorageBackend {
  return {
    name: "r2",
    runtimes: ["cloudflare", "cloud"],
    module: "@vultro/storage-r2",
    exportName: "createR2Storage",
    options: {
      ...(options.binding ? { binding: options.binding } : {}),
      ...(options.prefix ? { prefix: options.prefix } : {}),
      ...(options.prefixEnv ? { prefixEnv: options.prefixEnv } : {}),
    },
    create: (runtime) => {
      if (runtime !== "cloudflare" && runtime !== "cloud") {
        throw new Error(`r2Storage only supports cloudflare/cloud, got `);
      }
      return createR2Storage(options);
    },
  };
}

/** 把 R2 bucket 包装成 `BlobStore`；前缀在这里统一加上。 */
export function createR2BlobStore(options: R2StorageOptions): BlobStore {
  const prefix = options.prefix?.replace(/^\/+|\/+$/g, "");
  const keyOf = (key: string) => (prefix ? `${prefix}/${key}` : key);
  return {
    kind: "r2",
    async put(key, bytes, putOptions) {
      await options.bucket.put(keyOf(key), bytes, {
        httpMetadata: {
          contentType: putOptions?.contentType ?? "application/octet-stream",
        },
      });
    },
    async get(key) {
      const object = await options.bucket.get(keyOf(key));
      if (!object) return null;
      return {
        bytes: new Uint8Array(await object.arrayBuffer()),
        ...(object.httpMetadata?.contentType
          ? { contentType: object.httpMetadata.contentType }
          : {}),
      };
    },
    async delete(key) {
      await options.bucket.delete(keyOf(key));
    },
    async head(key) {
      if (!options.bucket.head) return null;
      const result = (await options.bucket.head(keyOf(key))) as {
        size?: number;
        httpMetadata?: { contentType?: string };
      } | null;
      if (!result) return null;
      return {
        size: Number(result.size ?? 0),
        ...(result.httpMetadata?.contentType
          ? { contentType: result.httpMetadata.contentType }
          : {}),
      };
    },
  };
}
