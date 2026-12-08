import type { BlobStore } from "./blob-store.ts";
import type { StorageD1DatabaseLike } from "./d1.ts";
import { D1StoragePersistence } from "./d1-persistence.ts";
import {
  StorageService,
  type Storage,
  type StoragePersistence,
  type StorageSql,
} from "./storage.ts";

/**
 * ============================================================================
 * Storage factory and resolution context
 * ============================================================================
 *
 * Every Runtime namespace (app / component) needs its own Storage instance. Storage backend
 * packages (`@vultro/storage-r2` / `-local` / `-s3`) export only a factory:
 *
 * ```ts
 * const storage = createR2Storage({ binding: "VULTRO_R2" });
 * // storage(ctx) => Storage
 * ```
 *
 * `ctx` is provided by the Runtime and contains the current namespace, SQL executor, D1
 * binding, and Worker env. This lets the same factory serve DO SQLite, D1, and native
 * SQLite without the backend package knowing runtime wiring details.
 */

/** Context provided by the Runtime when resolving Storage. */
export interface StorageContext {
  /** Synchronous SQL (DO SQLite / bun:sqlite / node:sqlite). */
  sql?: StorageSql;
  /** Asynchronous SQL (D1 / Bun / Node adapters); takes precedence over `sql` when provided. */
  d1?: StorageD1DatabaseLike;
  /** Worker env / process environment; R2 / S3 and other backends read bindings and
   * credentials from here. */
  env: Record<string, unknown>;
  /** Current namespace; an empty string means app. */
  namespace: string;
  /** Public URL of the deployment. */
  deploymentUrl?: string;
  /** Route prefix (`v1` / `/v1`). */
  prefix?: string;
}

/** Factory that creates Storage from a context; the Runtime depends only on this signature. */
export type StorageFactory = (context: StorageContext) => Storage;

/** Runtime that supports a Storage backend. */
export type StorageRuntime = "cloudflare" | "cloud" | "bun" | "node";

/**
 * Storage backend selector at the config layer.
 *
 * `vultro.config.ts` stores only a serializable module name + export name + options; the
 * generated entry (CF / Bun / Node) imports the corresponding package and calls the
 * factory. This lets config write `storage: s3Storage()` without the runtime needing a
 * static dependency on every backend.
 *
 * `runtimes` is used for startup / build-time config validation: for example, `local`
 * depends on `node:fs`, so on Cloudflare it must fail immediately in
 * `resolveVultroConfig()`, rather than waiting for a request to arrive.
 */
export interface StorageBackend {
  /** Backend name (`r2` / `s3` / `local`), used for validation and logging. */
  readonly name: string;
  /** List of runtimes that support this backend. */
  readonly runtimes: readonly StorageRuntime[];
  /** Package name that exports the factory. */
  readonly module: string;
  /** Factory export name. */
  readonly exportName: string;
  /** Serializable options; credentials must be read from env, not written to config. */
  readonly options?: Record<string, unknown>;
  /**
   * Create a Storage factory with the current options.
   *
   * The first argument is the current runtime, so backends can validate the platform;
   * generated entries rebuild the same factory from module + exportName + options.
   */
  create(runtime: StorageRuntime): StorageFactory;
}

/** Options for `createStorageFactory`. */
export interface StorageFactoryOptions {
  /** Synchronous SQL executor; mutually exclusive with `persistence`. */
  sql?: StorageSql;
  /** Creates async persistence per namespace; used by D1 / Bun / Node. */
  persistence?: (namespace: string) => StoragePersistence;
  /** File byte backend. */
  blobs?: BlobStore;
  /** Public URL of the deployment. */
  deploymentUrl?: string;
  /** Route prefix (`v1` / `/v1`). */
  prefix?: string;
}

/** Builds a StorageService from the context SQL / D1; backend packages only pick `blobs`. */
export function createStorageFromContext(
  context: StorageContext,
  blobs?: BlobStore,
): Storage {
  if (!context.d1 && !context.sql) {
    throw new Error(
      "Storage backend requires a SQL or D1 database from the runtime context",
    );
  }
  return new StorageService({
    ...(context.d1
      ? {
          persistence: new D1StoragePersistence(context.d1, context.namespace),
        }
      : { sql: context.sql! }),
    ...(blobs ? { blobs } : {}),
    ...(context.deploymentUrl ? { deploymentUrl: context.deploymentUrl } : {}),
    ...(context.prefix ? { prefix: context.prefix } : {}),
    namespace: context.namespace,
  });
}

/**
 * Create a generic Storage factory.
 *
 * Mainly for tests / embedded use; production backend packages use
 * `createStorageFromContext` + their own BlobStore.
 */
export function createStorageFactory(options: StorageFactoryOptions): StorageFactory {
  return (context) =>
    new StorageService({
      ...(options.sql || context.sql ? { sql: options.sql ?? context.sql } : {}),
      ...(options.persistence
        ? { persistence: options.persistence(context.namespace) }
        : {}),
      ...(options.blobs ? { blobs: options.blobs } : {}),
      ...(options.deploymentUrl || context.deploymentUrl
        ? { deploymentUrl: options.deploymentUrl ?? context.deploymentUrl }
        : {}),
      ...(options.prefix || context.prefix
        ? { prefix: options.prefix ?? context.prefix }
        : {}),
      namespace: context.namespace,
    });
}

/** Options for `createD1StorageFactory`. */
export interface D1StorageFactoryOptions {
  /** Async database already adapted to the D1 shape (D1 / Bun SQL / node:sqlite adapter). */
  database: StorageD1DatabaseLike;
  blobs?: BlobStore;
  deploymentUrl?: string;
  prefix?: string;
}

/**
 * Create a factory for "async SQL metadata + optional BlobStore".
 *
 * Reserved for callers that hold a database connection directly; the default runtime
 * factory normally obtains the same database via `StorageContext.d1`.
 */
export function createD1StorageFactory(options: D1StorageFactoryOptions): StorageFactory {
  return createStorageFactory({
    persistence: (namespace) => new D1StoragePersistence(options.database, namespace),
    ...(options.blobs ? { blobs: options.blobs } : {}),
    ...(options.deploymentUrl ? { deploymentUrl: options.deploymentUrl } : {}),
    ...(options.prefix ? { prefix: options.prefix } : {}),
  });
}
