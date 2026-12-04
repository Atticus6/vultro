/**
 * ============================================================================
 * 文件字节存储接口（BlobStore）
 * ============================================================================
 *
 * `StorageService` 负责「元数据 + 上传 token + 下载 URL」，**字节**的落盘位置
 * 由各存储后端包实现这个接口：
 *
 * - `@vultro/storage-r2`：Cloudflare R2；
 * - `@vultro/storage-local`：Bun / Node 本地文件夹；
 * - `@vultro/storage-s3`：S3 / MinIO（Bun 原生客户端）。
 *
 * 约定：**key 不含前缀**。`StorageService` 只产出 `objects/<id>` 这样的逻辑
 * key，前缀（bucket 内的目录）由各适配器自己的配置决定。这样同一份元数据
 * 可以在不同后端之间迁移，只要前缀配置对齐即可。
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
