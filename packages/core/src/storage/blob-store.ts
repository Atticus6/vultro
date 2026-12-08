/**
 * ============================================================================
 * File byte storage interface (BlobStore)
 * ============================================================================
 *
 * `StorageService` handles "metadata + upload token + download URL"; where the **bytes**
 * are stored is implemented by each storage backend package through this interface:
 *
 * - `@vultro/storage-r2`: Cloudflare R2;
 * - `@vultro/storage-local`: Bun / Node local folder;
 * - `@vultro/storage-s3`: S3 / MinIO (Bun native client).
 *
 * Convention: **keys do not include a prefix**. `StorageService` only produces logical
 * keys like `objects/<id>`; the prefix (directory within the bucket) is determined by
 * each adapter's own config. This lets the same metadata migrate between backends as long
 * as the prefix configuration matches.
 */

/** Optional metadata for writes. */
export interface BlobStorePutOptions {
  /** MIME type; written back as `content-type` on download. */
  contentType?: string;
}

/** Read result. */
export interface BlobStoreObject {
  bytes: Uint8Array;
  contentType?: string;
}

/**
 * Minimal byte storage interface.
 *
 * Contains only the four required operations; `head` is optional, and when an adapter
 * does not support it, `StorageService` falls back to `get` + reading the length (or uses
 * the size recorded in the metadata table).
 */
export interface BlobStore {
  /** Adapter identifier, used for logs / dashboard display (`r2` / `s3` / `local`). */
  readonly kind: string;
  put(key: string, bytes: Uint8Array, options?: BlobStorePutOptions): Promise<void>;
  get(key: string): Promise<BlobStoreObject | null>;
  delete(key: string): Promise<void>;
  head?(key: string): Promise<{ size: number; contentType?: string } | null>;
}
