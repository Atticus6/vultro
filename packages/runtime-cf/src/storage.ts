import {
  createStorageFactory,
  type BlobStore,
  type StorageFactory,
} from "@vultro/core/storage";
import { createR2Storage, type CreateR2StorageOptions } from "@vultro/storage-r2";

/**
 * ============================================================================
 * Cloudflare 默认 Storage
 * ============================================================================
 *
 * Cloudflare 运行时的 `ctx.storage` 默认组合：
 *
 * - 元数据：DO SQLite（默认）或 D1 直连模式下的 D1，由 Runtime 通过
 *   `StorageContext` 注入；
 * - 字节：R2 绑定（`VULTRO_R2` / `cloudflare.r2`）。
 *
 * R2 未配置时字节回退到 DO SQLite 的 base64 副本，本地开发仍然零配置。
 * 自定义 S3 / 其他后端通过 `blobs` 覆盖。
 */
export interface CloudflareStorageOptions extends CreateR2StorageOptions {
  /** 自定义字节后端；优先于 R2。 */
  blobs?: BlobStore;
}

/** 创建 Cloudflare 运行时的默认 Storage 工厂。 */
export function createCloudflareStorage(
  options: CloudflareStorageOptions = {},
): StorageFactory {
  if (options.blobs) {
    return createStorageFactory({ blobs: options.blobs });
  }
  return createR2Storage(options);
}
