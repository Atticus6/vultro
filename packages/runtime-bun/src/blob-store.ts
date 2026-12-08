/**
 * Compatibility entry: the local-disk BlobStore moved to `@vultro/storage-local`.
 *
 * The `@vultro/runtime-bun/blob-store` subpath is kept so existing apps do not have to
 * change their imports; new code should import from `@vultro/storage-local` directly.
 */
export {
  createLocalBlobStore,
  localBlobPath,
  type LocalBlobStoreOptions,
} from "@vultro/storage-local";
