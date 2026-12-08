import type { BlobStore, StorageFactory } from "@vultro/core/storage";
import { createLocalStorage } from "@vultro/storage-local";

/**
 * ============================================================================
 * Default Node Storage
 * ============================================================================
 *
 * The default `ctx.storage` composition for the Node runtime:
 *
 * - metadata: the native SQLite opened by `node:sqlite` (passed in by the Runtime through
 *   `StorageContext.d1`);
 * - bytes: the local `<dataDir>/blobs` folder.
 *
 * Semantically identical to the Bun version; only the SQLite driver differs, so the
 * composition logic of `@vultro/storage-local` is shared.
 */
export interface NodeStorageOptions {
  /** Data directory; defaults to `.vultro`. */
  dataDir?: string;
  /** Local byte directory; defaults to `<dataDir>/blobs`. */
  blobDir?: string;
  /** `"none"` disables the local folder; or pass a custom BlobStore. */
  blobs?: "none" | BlobStore;
}

/** Creates the default Storage factory for the Node runtime. */
export function createNodeStorage(options: NodeStorageOptions = {}): StorageFactory {
  return createLocalStorage({
    root: options.blobDir ?? `${options.dataDir ?? ".vultro"}/blobs`,
    ...(options.blobs ? { blobs: options.blobs } : {}),
  });
}
