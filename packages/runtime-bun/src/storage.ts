import type { BlobStore, StorageFactory } from "@vultro/core/storage";
import { createLocalStorage } from "@vultro/storage-local";

/**
 * ============================================================================
 * Default Bun Storage
 * ============================================================================
 *
 * The default `ctx.storage` composition for the Bun runtime:
 *
 * - metadata: the native SQLite opened by `Bun.SQL` (passed in by the Runtime through
 *   `StorageContext.d1`);
 * - bytes: the local `<dataDir>/blobs` folder.
 *
 * To switch to S3 / a custom directory, pass `blobs` / `blobDir`; passing `"none"` keeps
 * only the base64 copies inside SQLite.
 */
export interface BunStorageOptions {
  /** Data directory; defaults to `.vultro`. */
  dataDir?: string;
  /** Local byte directory; defaults to `<dataDir>/blobs`. */
  blobDir?: string;
  /** `"none"` disables the local folder; or pass a custom BlobStore. */
  blobs?: "none" | BlobStore;
}

/** Creates the default Storage factory for the Bun runtime. */
export function createBunStorage(options: BunStorageOptions = {}): StorageFactory {
  return createLocalStorage({
    root: options.blobDir ?? `${options.dataDir ?? ".vultro"}/blobs`,
    ...(options.blobs ? { blobs: options.blobs } : {}),
  });
}
