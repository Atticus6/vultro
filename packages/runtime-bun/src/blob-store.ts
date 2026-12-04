/**
 * 兼容入口：本地磁盘 BlobStore 已移到 `@vultro/storage-local`。
 *
 * 保留 `@vultro/runtime-bun/blob-store` 这个子路径，避免已有应用改 import；
 * 新代码建议直接从 `@vultro/storage-local` 引入。
 */
export {
  createLocalBlobStore,
  localBlobPath,
  type LocalBlobStoreOptions,
} from "@vultro/storage-local";
