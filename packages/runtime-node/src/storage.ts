import type { BlobStore, StorageFactory } from "@vultro/core/storage";
import { createLocalStorage } from "@vultro/storage-local";

/**
 * ============================================================================
 * Node 默认 Storage
 * ============================================================================
 *
 * Node 运行时的 `ctx.storage` 默认组合：
 *
 * - 元数据：`node:sqlite` 打开的原生 SQLite（Runtime 通过 `StorageContext.d1`
 *   传入）；
 * - 字节：`<dataDir>/blobs` 本地文件夹。
 *
 * 与 Bun 版语义完全一致；差异只在 SQLite 驱动，因此共享
 * `@vultro/storage-local` 的组合逻辑。
 */
export interface NodeStorageOptions {
  /** 数据目录，默认 `.vultro`。 */
  dataDir?: string;
  /** 本地字节目录；默认 `<dataDir>/blobs`。 */
  blobDir?: string;
  /** `"none"` 关闭本地文件夹；或传自定义 BlobStore。 */
  blobs?: "none" | BlobStore;
}

/** 创建 Node 运行时的默认 Storage 工厂。 */
export function createNodeStorage(options: NodeStorageOptions = {}): StorageFactory {
  return createLocalStorage({
    root: options.blobDir ?? `${options.dataDir ?? ".vultro"}/blobs`,
    ...(options.blobs ? { blobs: options.blobs } : {}),
  });
}
