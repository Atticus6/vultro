/**
 * ============================================================================
 * 文件字节存储适配器（BlobStore）
 * ============================================================================
 *
 * `StorageService` 负责「元数据 + 上传 token + 下载 URL」，**字节**的落盘位置
 * 由这里的适配器决定。把两者拆开的原因：
 *
 * - 元数据必须同步可读（`getMetadata` / `list` / dashboard 的 count 都是同步
 *   方法），所以只能留在 SQLite / D1；
 * - 字节体积大、增长快，应该放到对象存储或本地磁盘，而不是塞进数据库；
 * - 不同部署环境可用的后端不同：Cloudflare 只有 R2，Bun 有本地磁盘，跨云
 *   部署常见 S3 / MinIO。用同一个接口把它们统一起来。
 *
 * 约定：**key 不含前缀**。`StorageService` 只产出 `objects/<id>` 这样的逻辑
 * key，前缀（bucket 内的目录）由各适配器自己的配置决定。这样同一份元数据
 * 可以在不同后端之间迁移，只要前缀配置对齐即可。
 *
 * 本文件只放**平台无关**的接口与 R2 适配器（R2 的 bucket 形状是 Cloudflare
 * 的通用约定，Cloudflare 侧直接复用）。依赖具体运行时 API 的实现放在各自
 * 的适配包里：
 *
 * - `@vultro/runtime-bun`：`createLocalBlobStore`（本地磁盘）、`createS3BlobStore`
 *   （基于 Bun 原生 `Bun.S3Client`）；
 * - 其他平台按同样的接口自行实现。
 */

/** 写入时的可选元信息。 */
export interface BlobStorePutOptions {
  /** MIME 类型；用于下载时回写 `content-type`。 */
  contentType?: string;
}

/** 读取结果。 */
export interface BlobStoreObject {
  bytes: Uint8Array;
  contentType?: string;
}

/**
 * 字节存储的最小接口。
 *
 * 只包含四个必需操作；`head` 是可选的，适配器不支持时 `StorageService`
 * 会退回 `get` + 读长度（或者直接用元数据表里记录的大小）。
 */
export interface BlobStore {
  /** 适配器标识，用于日志 / dashboard 展示（`r2` / `s3` / `local`）。 */
  readonly kind: string;
  put(key: string, bytes: Uint8Array, options?: BlobStorePutOptions): Promise<void>;
  get(key: string): Promise<BlobStoreObject | null>;
  delete(key: string): Promise<void>;
  head?(key: string): Promise<{ size: number; contentType?: string } | null>;
}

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
