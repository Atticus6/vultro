/**
 * ============================================================================
 * @vultro/core/storage
 * ============================================================================
 *
 * Vultro 的文件存储抽象（`ctx.storage`）。它把「元数据」和「文件字节」拆成
 * 两个可替换的接口：
 *
 * - `StoragePersistence`：文件元数据、上传 token；默认实现是 SQLite，
 *   D1 / Bun / Node 的异步 SQL 走 `D1StoragePersistence`；
 * - `BlobStore`：文件字节；具体后端在独立包中实现：
 *   - `@vultro/storage-r2`：Cloudflare R2；
 *   - `@vultro/storage-local`：Bun / Node 本地文件夹；
 *   - `@vultro/storage-s3`：S3 / MinIO。
 *
 * 运行时只需要传一个 `StorageFactory`（`(context) => Storage`），Runtime 会按
 * namespace（app / 组件）解析 SQL / D1 / env 后创建 `Storage` 实例。具体默认值：
 *
 * - Cloudflare：DO SQLite（或 D1）+ R2；
 * - Bun / Node：原生 SQLite + `<dataDir>/blobs` 文件夹。
 */

export {
  MAX_STORAGE_BYTES,
  SqlStoragePersistence,
  StorageService,
  type FileMetadata,
  type Storage,
  type StorageFile,
  type StorageListOptions,
  type StorageListResult,
  type StoragePersistence,
  type StorageRow,
  type StorageRowRecord,
  type StorageServiceOptions,
  type StorageSnapshotFile,
  type StorageSql,
  type StorageSqlValue,
} from "./storage.ts";
export type { BlobStore, BlobStoreObject, BlobStorePutOptions } from "./blob-store.ts";
export {
  createD1StorageFactory,
  createStorageFactory,
  createStorageFromContext,
  type D1StorageFactoryOptions,
  type StorageBackend,
  type StorageContext,
  type StorageFactory,
  type StorageFactoryOptions,
  type StorageRuntime,
} from "./factory.ts";
export { D1StoragePersistence } from "./d1-persistence.ts";
export type {
  StorageD1DatabaseLike,
  StorageD1PreparedStatementLike,
  StorageD1ResultLike,
} from "./d1.ts";
