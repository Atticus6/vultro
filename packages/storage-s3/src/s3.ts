/**
 * ============================================================================
 * S3 storage backend (`@vultro/storage-s3`, native Bun implementation)
 * ============================================================================
 *
 * Uses Bun's built-in `Bun.S3Client` directly, so SigV4 is never hand-written:
 *
 * - signing, retries, multipart uploads and concurrency are all handled by the
 *   native Bun implementation;
 * - works with AWS S3 and compatible services such as MinIO / the S3 gateway of
 *   Cloudflare R2;
 * - zero extra dependencies (no `@aws-sdk/*`).
 *
 * The configuration looks like:
 *
 * ```ts
 * import { s3Storage } from "@vultro/storage-s3";
 * export default defineConfig({ storage: s3Storage() });
 * ```
 *
 * Credentials are read from env (`S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY`)
 * and never written into the config file. `Bun.S3Client` only exists in a Bun
 * process; Cloudflare Workers should use `@vultro/storage-r2`.
 */

import {
  createStorageFromContext,
  type BlobStore,
  type BlobStoreObject,
  type BlobStorePutOptions,
  type StorageBackend,
  type StorageFactory,
} from "@vultro/core/storage";

/**
 * Minimal structural type for `Bun.S3Client`.
 *
 * Declares only the methods this adapter uses instead of depending on the full
 * `bun-types` definitions, so a Bun upgrade that changes signatures does not
 * break this file.
 */
interface S3ClientLike {
  write(
    path: string,
    data: Uint8Array | ArrayBuffer | string | Blob,
    options?: Record<string, unknown>,
  ): Promise<number>;
  file(path: string, options?: Record<string, unknown>): S3FileLike;
  delete(path: string, options?: Record<string, unknown>): Promise<void>;
  stat(path: string, options?: Record<string, unknown>): Promise<S3StatsLike>;
  exists(path: string, options?: Record<string, unknown>): Promise<boolean>;
}

/** The subset of the `S3File` returned by `Bun.S3Client` that we use. */
interface S3FileLike {
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  type?: string;
  exists(): Promise<boolean>;
  delete(): Promise<void>;
}

/** Shape returned by `stat()`. */
interface S3StatsLike {
  size: number;
  type?: string;
}

/** Shape of the `Bun.S3Client` constructor. */
type S3ClientConstructor = new (options?: Record<string, unknown>) => S3ClientLike;

/**
 * Configuration for S3 (and compatible implementations such as MinIO / the R2
 * S3 gateway).
 *
 * Field names match the `Bun.S3Client` options so they can be cross-checked
 * against the official docs; `prefix` is an extra concept of this adapter (one
 * bucket hosting several deployments).
 */
export interface S3BlobStoreOptions {
  /** Bucket name. */
  bucket: string;
  /**
   * Region, for example `us-east-1`.
   *
   * Private deployments such as MinIO usually use `us-east-1` as a placeholder:
   * most implementations do not validate it, but the signing algorithm needs
   * it.
   */
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /**
   * Custom endpoint, for example `https://s3.us-east-1.amazonaws.com` or
   * `http://127.0.0.1:9000` (MinIO). When omitted, `Bun.S3Client` builds the
   * official AWS hostname.
   */
  endpoint?: string;
  /** Object key prefix so one bucket can host several deployments. */
  prefix?: string;
  /** Session token for temporary credentials. */
  sessionToken?: string;
}

/**
 * Create a bytes backend backed by `Bun.S3Client`.
 *
 * Every object operation is delegated to the native Bun implementation; all
 * this does is:
 * 1. prefix logical keys (`objects/<id>`) with the configured prefix;
 * 2. adapt the `S3File` shape to the `BlobStore` `{ bytes, contentType }`.
 *
 * ```ts
 * const blobs = createS3BlobStore({
 *   bucket: "my-bucket",
 *   region: "us-east-1",
 *   accessKeyId: process.env.S3_ACCESS_KEY_ID!,
 *   secretAccessKey: process.env.S3_SECRET_ACCESS_KEY!,
 * });
 * await createBunRuntime({ modules, dataDir: ".vultro", blobs });
 * ```
 */
export function createS3BlobStore(options: S3BlobStoreOptions): BlobStore {
  const S3Client = (globalThis as { Bun?: { S3Client?: S3ClientConstructor } }).Bun
    ?.S3Client;
  if (!S3Client) {
    // Fail loudly instead of degrading silently: configuring S3 means the
    // files are expected to actually land in S3.
    throw new Error(
      "Bun.S3Client is not available in this runtime; the @vultro/storage-s3 adapter requires Bun",
    );
  }

  const prefix = options.prefix?.replace(/^\/+|\/+$/g, "");
  /** Logical key → actual key inside the bucket. */
  const keyOf = (key: string) => (prefix ? `${prefix}/${key}` : key);

  // Credentials are handed to Bun at construction time and never passed again.
  const client = new S3Client({
    bucket: options.bucket,
    region: options.region,
    accessKeyId: options.accessKeyId,
    secretAccessKey: options.secretAccessKey,
    ...(options.endpoint ? { endpoint: options.endpoint } : {}),
    ...(options.sessionToken ? { sessionToken: options.sessionToken } : {}),
  });

  return {
    kind: "s3",
    async put(key, bytes, putOptions: BlobStorePutOptions = {}) {
      await client.write(keyOf(key), bytes, {
        ...(putOptions.contentType ? { type: putOptions.contentType } : {}),
      });
    },
    async get(key): Promise<BlobStoreObject | null> {
      const target = keyOf(key);
      const file = client.file(target);
      // Check existence first: `arrayBuffer()` throws when the object is
      // missing, but "missing" should be expressed as null so StorageService
      // falls back to the SQLite copy.
      if (!(await file.exists())) return null;
      const bytes = new Uint8Array(await file.arrayBuffer());
      // `S3File.type` is lazy and always an empty string (it never issues a
      // request), so the MIME type has to come from the `stat()` response.
      const stats = await client.stat(target);
      return {
        bytes,
        ...(stats.type && stats.type !== "application/octet-stream"
          ? { contentType: stats.type }
          : {}),
      };
    },
    async delete(key) {
      // Bun's delete does not fail for a missing object, matching S3 (idempotent).
      await client.delete(keyOf(key));
    },
    async head(key) {
      const target = keyOf(key);
      if (!(await client.exists(target))) return null;
      const stats = await client.stat(target);
      return {
        size: stats.size,
        ...(stats.type && stats.type !== "application/octet-stream"
          ? { contentType: stats.type }
          : {}),
      };
    },
  };
}

/** Options for creating the S3 storage factory; missing fields are read from env. */
export interface CreateS3StorageOptions {
  bucket?: string;
  region?: string;
  endpoint?: string;
  prefix?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  /** Env var names for the credentials; default to `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY`. */
  accessKeyEnv?: string;
  secretKeyEnv?: string;
}

/** Read configuration from StorageContext.env or from Bun / Node process.env. */
function readEnv(
  context: { env: Record<string, unknown> },
  key: string,
): string | undefined {
  const value = context.env[key];
  if (typeof value === "string" && value) return value;
  const processEnv = (
    globalThis as { process?: { env?: Record<string, string | undefined> } }
  ).process?.env;
  const fallback = processEnv?.[key];
  return typeof fallback === "string" && fallback ? fallback : undefined;
}

/**
 * Create the S3 storage factory.
 *
 * Configuration is taken from `options` first, then `context.env`, then
 * `process.env`. A missing bucket / region / credential throws instead of
 * silently writing files into the SQLite copy.
 */
export function createS3Storage(options: CreateS3StorageOptions = {}): StorageFactory {
  return (context) => {
    const bucket = options.bucket ?? readEnv(context, "S3_BUCKET");
    const region = options.region ?? readEnv(context, "S3_REGION") ?? "us-east-1";
    const accessKeyId =
      options.accessKeyId ?? readEnv(context, options.accessKeyEnv ?? "S3_ACCESS_KEY_ID");
    const secretAccessKey =
      options.secretAccessKey ??
      readEnv(context, options.secretKeyEnv ?? "S3_SECRET_ACCESS_KEY");
    if (!bucket || !accessKeyId || !secretAccessKey) {
      throw new Error(
        "S3 storage requires bucket, accessKeyId and secretAccessKey " +
          "(pass options or set S3_BUCKET / S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY)",
      );
    }
    const blobs = createS3BlobStore({
      bucket,
      region,
      accessKeyId,
      secretAccessKey,
      ...(options.endpoint ? { endpoint: options.endpoint } : {}),
      ...(options.prefix ? { prefix: options.prefix } : {}),
      ...(options.sessionToken ? { sessionToken: options.sessionToken } : {}),
    });
    return createStorageFromContext(context, blobs);
  };
}

/** Config-level selector: `storage: s3Storage()`. */
export function s3Storage(options: CreateS3StorageOptions = {}): StorageBackend {
  return {
    name: "s3",
    runtimes: ["bun", "node"],
    module: "@vultro/storage-s3",
    exportName: "createS3Storage",
    options: {
      ...(options.bucket ? { bucket: options.bucket } : {}),
      ...(options.region ? { region: options.region } : {}),
      ...(options.endpoint ? { endpoint: options.endpoint } : {}),
      ...(options.prefix ? { prefix: options.prefix } : {}),
      ...(options.accessKeyEnv ? { accessKeyEnv: options.accessKeyEnv } : {}),
      ...(options.secretKeyEnv ? { secretKeyEnv: options.secretKeyEnv } : {}),
    },
    create: (runtime) => {
      if (runtime !== "bun" && runtime !== "node") {
        throw new Error(`s3Storage only supports bun/node, got `);
      }
      return createS3Storage(options);
    },
  };
}
