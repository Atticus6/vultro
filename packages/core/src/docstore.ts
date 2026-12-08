/**
 * ============================================================================
 * Document store backend interface
 * ============================================================================
 *
 * One package per document store backend, each exporting an object that implements
 * `DocStoreBackend`:
 *
 * - `@vultro/docstore-sqlite` -> `sqliteStore()`
 * - `@vultro/docstore-d1` -> `d1Store()`
 * - `@vultro/docstore-postgres` -> `pgStore()`
 * - `@vultro/docstore-mysql` -> `mysqlStore()`
 *
 * The interface includes both metadata (name / runtimes / serialization info) and a
 * `create()` method; each backend package decides which driver to use and how to
 * construct the `DocumentStore`. The runtime only provides `DocStoreContext`; backend
 * branches are no longer hard-coded.
 */

import type { DocumentStore } from "./document-store.ts";
import type { D1DatabaseLike } from "./d1.ts";
import type { SchemaInfo } from "./schema.ts";
import type { SqlExecutor } from "./sql.ts";

/** Minimal structural type for a Postgres client (compatible with `pg` / `postgres`). */
export interface PostgresClientLike {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: T[]; rowCount?: number | null }>;
  transaction?<T>(callback: (client: PostgresClientLike) => Promise<T>): Promise<T>;
}

/** Minimal structural type for a MySQL / TiDB client (compatible with `mysql2`). */
export interface MysqlClientLike {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ):
    | Promise<{ rows?: T[]; affectedRows?: number; insertId?: number }>
    | Promise<[T[], unknown]>;
  transaction?<T>(callback: (client: MysqlClientLike) => Promise<T>): Promise<T>;
}

/** Document store backend type. */
export type DocStoreKind = "sqlite" | "d1" | "postgres" | "mysql";

/** Runtimes that support document store backends. */
export type DocStoreRuntime = "cloudflare" | "cloud" | "bun" | "node";

/**
 * Context provided by the runtime when creating a document store.
 *
 * Choose sync SQL or async SQL; external database clients are injected by the platform
 * adapter layer.
 */
export interface DocStoreContext {
  schema: SchemaInfo;
  /** Synchronous executor for DO SQLite / native SQLite. */
  sql?: SqlExecutor;
  /** D1 / async SQL adapter (local SQLite in Bun / Node also uses this path). */
  d1?: D1DatabaseLike;
  /** Postgres client (`pg`). */
  postgres?: PostgresClientLike;
  /** MySQL client (`mysql2`). */
  mysql?: MysqlClientLike;
}

/**
 * Backend implementation registry.
 *
 * The config phase only needs a pure selector (it cannot import core runtime classes, or
 * Node's strip-only TS loader will resolve to parameter properties); the actual `create`
 * implementation is registered by each package's `./runtime` subpath when the generated
 * entry loads.
 */
export type DocStoreCreator = (
  runtime: DocStoreRuntime,
  context: DocStoreContext,
) => DocumentStore;

/** Async database adapter (Postgres / MySQL -> D1DatabaseLike). */
export type DocStoreDatabaseCreator = (
  runtime: DocStoreRuntime,
  context: DocStoreDatabaseContext,
) => D1DatabaseLike;

/** Context for creating a database adapter. */
export interface DocStoreDatabaseContext {
  postgres?: PostgresClientLike;
  mysql?: MysqlClientLike;
}

const docStoreCreators = new Map<DocStoreKind, DocStoreCreator>();
const docStoreDatabaseCreators = new Map<DocStoreKind, DocStoreDatabaseCreator>();

/** Registers a backend; each `@vultro/docstore-*` package calls it from `./runtime`. */
export function registerDocStore(name: DocStoreKind, create: DocStoreCreator): void {
  docStoreCreators.set(name, create);
}

/** Registers an async database adapter; used by the Postgres / MySQL packages. */
export function registerDocStoreDatabase(
  name: DocStoreKind,
  create: DocStoreDatabaseCreator,
): void {
  docStoreDatabaseCreators.set(name, create);
}

/** Selector called at runtime; throws a clear error when none is registered. */
export function resolveDocStoreCreator(name: DocStoreKind): DocStoreCreator {
  const create = docStoreCreators.get(name);
  if (!create) {
    throw new Error(
      `Document store backend "${name}" is not registered; import its "/runtime" subpath in the generated entry`,
    );
  }
  return create;
}

/** Resolves a database adapter; undefined when unregistered, so the caller can fall back. */
export function resolveDocStoreDatabaseCreator(
  name: DocStoreKind,
): DocStoreDatabaseCreator | undefined {
  return docStoreDatabaseCreators.get(name);
}

/** Document store backend selector + factory. */
export interface DocStoreBackend {
  readonly name: DocStoreKind;
  /** Runtimes supported by this backend; a mismatch fails at startup / bundle time. */
  readonly runtimes: readonly DocStoreRuntime[];
  /** Package that exports the selector; the generated entry imports from it. */
  readonly module: string;
  /** Selector export name (for example, `pgStore`). */
  readonly exportName: string;
  /** Serializable options (binding / env var names); never connection strings or passwords. */
  readonly options?: Record<string, unknown>;
  /**
   * Creates the actual DocumentStore for the runtime context.
   *
   * The first argument is the current runtime, so the same backend can choose an
   * implementation / validate per platform.
   */
  create(runtime: DocStoreRuntime, context: DocStoreContext): DocumentStore;
  /**
   * Optional async database adapter; Postgres / MySQL use it to wrap the external client as
   * the `D1DatabaseLike` used by internal runtime services (storage / scheduler).
   */
  createDatabase?(
    runtime: DocStoreRuntime,
    context: DocStoreDatabaseContext,
  ): D1DatabaseLike;
}
