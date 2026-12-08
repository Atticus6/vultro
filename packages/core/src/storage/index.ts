/**
 * ============================================================================
 * @vultro/core/storage
 * ============================================================================
 *
 * Vultro's file storage abstraction (`ctx.storage`). It splits "metadata" and "file bytes" into
 * two replaceable interfaces:
 *
 * - `StoragePersistence`: file metadata and upload tokens; defaults to SQLite,
 *   with async SQL on D1 / Bun / Node going through `D1StoragePersistence`;
 * - `BlobStore`: file bytes; concrete backends are implemented in separate packages:
 *   - `@vultro/storage-r2`: Cloudflare R2;
 *   - `@vultro/storage-local`: Bun / Node local folder;
 *   - `@vultro/storage-s3`: S3 / MinIO.
 *
 * The runtime only needs to pass a `StorageFactory` (`(context) => Storage`); the Runtime
 * then resolves SQL / D1 / env per namespace (app / component) and creates a `Storage`
 * instance. Defaults:
 *
 * - Cloudflare: DO SQLite (or D1) + R2;
 * - Bun / Node: native SQLite + the `<dataDir>/blobs` folder.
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
