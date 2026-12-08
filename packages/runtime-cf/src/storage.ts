import {
  createStorageFactory,
  type BlobStore,
  type StorageFactory,
} from "@vultro/core/storage";
import { createR2Storage, type CreateR2StorageOptions } from "@vultro/storage-r2";

/**
 * ============================================================================
 * Default Cloudflare Storage
 * ============================================================================
 *
 * The default `ctx.storage` composition for the Cloudflare runtime:
 *
 * - metadata: DO SQLite (default) or D1 in direct-D1 mode, injected by the
 *   Runtime through `StorageContext`;
 * - bytes: the R2 binding (`VULTRO_R2` / `cloudflare.r2`).
 *
 * When R2 is not configured the bytes fall back to base64 copies in DO SQLite, so
 * local development stays zero-config. Custom S3 or other backends override this
 * through `blobs`.
 */
export interface CloudflareStorageOptions extends CreateR2StorageOptions {
  /** Custom byte backend; takes precedence over R2. */
  blobs?: BlobStore;
}

/** Creates the default Storage factory for the Cloudflare runtime. */
export function createCloudflareStorage(
  options: CloudflareStorageOptions = {},
): StorageFactory {
  if (options.blobs) {
    return createStorageFactory({ blobs: options.blobs });
  }
  return createR2Storage(options);
}
