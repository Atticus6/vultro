import type { BlobStore, StorageFactory } from "@vultro/core/storage";
import { createLocalStorage } from "@vultro/storage-local";

/**
 * ============================================================================
 * Bun 默认 Storage
 * ============================================================================
 *
 * Bun 运行时的 `ctx.storage` 默认组合：
 *
 * - 元数据：`Bun.SQL` 打开的原生 SQLite（Runtime 通过 `StorageContext.d1`
 *   传入）；
 * - 字节：`<dataDir>/blobs` 本地文件夹。
 *
 * 需要换成 S3 / 自定义目录时，传 `blobs` / `blobDir`；传 `"none"` 则只保留
 * SQLite 里的 base64 副本。
 */
export interface BunStorageOptions {
  /** 数据目录，默认 `.vultro`。 */
  dataDir?: string;
  /** 本地字节目录；默认 `<dataDir>/blobs`。 */
  blobDir?: string;
  /** `"none"` 关闭本地文件夹；或传自定义 BlobStore。 */
  blobs?: "none" | BlobStore;
}

/** 创建 Bun 运行时的默认 Storage 工厂。 */
export function createBunStorage(options: BunStorageOptions = {}): StorageFactory {
  return createLocalStorage({
    root: options.blobDir ?? `${options.dataDir ?? ".vultro"}/blobs`,
    ...(options.blobs ? { blobs: options.blobs } : {}),
  });
}
