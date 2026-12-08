import {
  createStorageFromContext,
  type BlobStore,
  type StorageBackend,
  type StorageFactory,
} from "@vultro/core/storage";

/**
 * ============================================================================
 * Cloudflare R2 storage backend (`@vultro/storage-r2`)
 * ============================================================================
 *
 * Only handles file **bytes**: it wraps an R2 bucket as a `BlobStore` and lets
 * `createStorageFromContext` combine it with DO SQLite / D1 metadata.
 *
 * The configuration looks like:
 *
 * ```ts
 * import { r2Storage } from "@vultro/storage-r2";
 * export default defineConfig({ cloudflare: { storage: r2Storage() } });
 * ```
 *
 * The runtime binding name defaults to `VULTRO_R2` and the prefix is read from
 * `VULTRO_R2_PREFIX`; when the bucket is absent it falls back to base64 copies
 * stored in the metadata table (zero-config local development).
 *
 * Convention: **keys never contain the prefix**. `StorageService` only produces
 * logical keys such as `objects/<id>`, and this adapter adds the prefix in one
 * place.
 */

/**
 * Minimal structural type for an R2 bucket.
 *
 * Only depends on the object-store operations actually needed (put/get/delete/
 * head) and never pulls in workers-types, so tests can use an in-memory fake
 * while production passes `env.VULTRO_R2` directly.
 */
export interface R2ObjectBodyLike {
  arrayBuffer(): Promise<ArrayBuffer>;
  httpMetadata?: { contentType?: string };
  size?: number;
}

export interface R2BucketLike {
  put(
    key: string,
    value: ArrayBuffer | Uint8Array | Blob | string,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<unknown>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  delete(key: string): Promise<void>;
  head?(key: string): Promise<unknown>;
}

export interface R2StorageOptions {
  bucket: R2BucketLike;
  /** Object key prefix so one bucket can host several deployments. */
  prefix?: string;
}

/** Options for creating the R2 storage factory. */
export interface CreateR2StorageOptions {
  /** Pass a bucket directly; not needed when the generated entry or runtime defaults read it from env. */
  bucket?: R2BucketLike;
  /** Worker binding name; defaults to `VULTRO_R2`. */
  binding?: string;
  /** Object key prefix; read from `VULTRO_R2_PREFIX` when omitted. */
  prefix?: string;
  /** Environment variable that holds the prefix; defaults to `VULTRO_R2_PREFIX`. */
  prefixEnv?: string;
}

/**
 * Create the R2 storage factory.
 *
 * A missing bucket in `ctx.env` is not an error: it falls back to the SQLite
 * base64 copy, so local `vite dev` can upload / download files without any R2
 * configuration.
 */
export function createR2Storage(options: CreateR2StorageOptions = {}): StorageFactory {
  const binding = options.binding ?? "VULTRO_R2";
  const prefixEnv = options.prefixEnv ?? "VULTRO_R2_PREFIX";
  return (context) => {
    const bucket = options.bucket ?? (context.env[binding] as R2BucketLike | undefined);
    const envPrefix = context.env[prefixEnv];
    const prefix =
      options.prefix ?? (typeof envPrefix === "string" ? envPrefix : undefined);
    const blobs =
      bucket && typeof bucket === "object"
        ? createR2BlobStore({ bucket, ...(prefix ? { prefix } : {}) })
        : undefined;
    return createStorageFromContext(context, blobs);
  };
}

/** Config-level selector: `cloudflare.storage: r2Storage()`. */
export function r2Storage(options: CreateR2StorageOptions = {}): StorageBackend {
  return {
    name: "r2",
    runtimes: ["cloudflare", "cloud"],
    module: "@vultro/storage-r2",
    exportName: "createR2Storage",
    options: {
      ...(options.binding ? { binding: options.binding } : {}),
      ...(options.prefix ? { prefix: options.prefix } : {}),
      ...(options.prefixEnv ? { prefixEnv: options.prefixEnv } : {}),
    },
    create: (runtime) => {
      if (runtime !== "cloudflare" && runtime !== "cloud") {
        throw new Error(`r2Storage only supports cloudflare/cloud, got `);
      }
      return createR2Storage(options);
    },
  };
}

/** Wrap an R2 bucket as a `BlobStore`; the prefix is applied in one place here. */
export function createR2BlobStore(options: R2StorageOptions): BlobStore {
  const prefix = options.prefix?.replace(/^\/+|\/+$/g, "");
  const keyOf = (key: string) => (prefix ? `${prefix}/${key}` : key);
  return {
    kind: "r2",
    async put(key, bytes, putOptions) {
      await options.bucket.put(keyOf(key), bytes, {
        httpMetadata: {
          contentType: putOptions?.contentType ?? "application/octet-stream",
        },
      });
    },
    async get(key) {
      const object = await options.bucket.get(keyOf(key));
      if (!object) return null;
      return {
        bytes: new Uint8Array(await object.arrayBuffer()),
        ...(object.httpMetadata?.contentType
          ? { contentType: object.httpMetadata.contentType }
          : {}),
      };
    },
    async delete(key) {
      await options.bucket.delete(keyOf(key));
    },
    async head(key) {
      if (!options.bucket.head) return null;
      const result = (await options.bucket.head(keyOf(key))) as {
        size?: number;
        httpMetadata?: { contentType?: string };
      } | null;
      if (!result) return null;
      return {
        size: Number(result.size ?? 0),
        ...(result.httpMetadata?.contentType
          ? { contentType: result.httpMetadata.contentType }
          : {}),
      };
    },
  };
}
