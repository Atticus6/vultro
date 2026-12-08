import type { DeploymentSnapshot } from "./snapshots.ts";
import type { Doc, HistoryEntry, PendingWrite } from "./database.ts";
import type {
  IndexInfo,
  SchemaInfo,
  SearchIndexInfo,
  TableInfo,
  VectorIndexInfo,
} from "./schema.ts";
import { searchEntryFor, searchTokenPrefixUpperBound } from "./search.ts";
import { decodeVector, documentVector, encodeVector, vectorBytes } from "./vector.ts";
import { convexToJson, jsonToConvex } from "./values.ts";

/**
 * ============================================================================
 * D1 persistence backend
 * ============================================================================
 *
 * Cloudflare D1 is an asynchronous SQL API, while Vultro's DocumentStore is currently
 * synchronous DO SQLite transaction engine. To give production deployments D1's
 * cross-instance / cross-region persistence, here we use the pattern "D1 as deployment
 * system of record, DO SQLite as transactional cache":
 *
 * - After each commit, asynchronously write the complete deployment snapshot to D1;
 * - On DO cold start, if local SQLite is empty, restore from D1;
 * - Snapshots and the History page share the same format; recovery still passes through
 *   real transactions and schema validation.
 *
 * This avoids converting the entire query engine to async, while still recovering from D1
 * when a DO is evicted / rebuilt. Later, if DocumentStore must become fully async, this
 * layer's synchronous cache can be replaced, but the persistence format and recovery
 * logic of `D1DeploymentStore` can remain unchanged.
 */

export interface D1ResultLike<T = unknown> {
  results?: T[];
  success?: boolean;
  meta?: unknown;
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>;
  run(): Promise<unknown>;
}

export interface D1DatabaseLike {
  prepare(sql: string): D1PreparedStatementLike;
  exec?(sql: string): Promise<unknown>;
  batch?(statements: D1PreparedStatementLike[]): Promise<unknown>;
}

export interface D1DeploymentSummary {
  id: string;
  version: number;
  updatedAt: number;
  size: number;
}

interface D1DeploymentRow {
  id: string;
  version: number;
  updated_at: number;
  data: string;
}

/** deployment snapshot table in D1; only the latest copy is kept per key. */
const TABLE = "_vultro_deployment_state";

/**
 * Read and write deployment snapshots to D1.
 *
 * `key` is used when one D1 database hosts multiple deployments; play defaults to
 * `global`, matching the DO instance name.
 */
export class D1DeploymentStore {
  constructor(
    private readonly database: D1DatabaseLike,
    private readonly key = "global",
  ) {}

  /** Creating tables is idempotent; it is safe to call on every startup. */
  async initialize(): Promise<void> {
    await this.database
      .prepare(
        `CREATE TABLE IF NOT EXISTS ${TABLE} (
           id TEXT PRIMARY KEY,
           version REAL NOT NULL,
           updated_at REAL NOT NULL,
           data TEXT NOT NULL
         )`,
      )
      .run();
  }

  /** Write / overwrite the current deployment snapshot. */
  async save(snapshot: DeploymentSnapshot): Promise<D1DeploymentSummary> {
    const data = JSON.stringify(snapshot);
    const updatedAt = Date.now();
    await this.database
      .prepare(
        `INSERT INTO ${TABLE} (id, version, updated_at, data)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           version = excluded.version,
           updated_at = excluded.updated_at,
           data = excluded.data`,
      )
      .bind(this.key, snapshot.deploymentVersion, updatedAt, data)
      .run();
    return {
      id: this.key,
      version: snapshot.deploymentVersion,
      updatedAt,
      size: new TextEncoder().encode(data).byteLength,
    };
  }

  /** Read the latest snapshot; return null when there is no record. */
  async load(): Promise<DeploymentSnapshot | null> {
    const row = await this.database
      .prepare(`SELECT id, version, updated_at, data FROM ${TABLE} WHERE id = ?`)
      .bind(this.key)
      .first<D1DeploymentRow>();
    if (!row) return null;
    return JSON.parse(row.data) as DeploymentSnapshot;
  }

  /** Reads only summary such as version / size, used by Dashboard status page. */
  async summary(): Promise<D1DeploymentSummary | null> {
    const row = await this.database
      .prepare(`SELECT id, version, updated_at, data FROM ${TABLE} WHERE id = ?`)
      .bind(this.key)
      .first<D1DeploymentRow>();
    if (!row) return null;
    return {
      id: row.id,
      version: Number(row.version),
      updatedAt: Number(row.updated_at),
      size: new TextEncoder().encode(row.data).byteLength,
    };
  }
}

/**
 * ============================================================================
 * D1 direct document storage (in-memory read cache + async D1 writes)
 * ============================================================================
 *
 * The real Cloudflare D1 API is asynchronous, while the existing transaction /
 * QueryBuilder engine is synchronous. To let the Runtime use D1 directly as its
 * persistence backend without rewriting the entire query engine, we adopt the following:
 *
 * - User queries / mutations use `D1AsyncTransaction` + `D1AsyncQueryBuilder`
 *   to read and write D1 directly and asynchronously (see d1-query.ts);
 * - The in-memory Map here is just a synchronous read-only Dashboard mirror, not used for
 *   user query execution;
 * - Writes update the mirror at the same time and are sent to D1 in batches;
 * - On write failure, roll back the mirror and throw from the mutation, so unpersisted
 *   results are never returned.
 *
 * This is not "making all DocumentStore methods async", but data no longer goes through
 * DO SQLite as an intermediary: D1 is the document system of record, DO only serializes
 * transactions. For small/medium deployments it can be used directly; very large datasets
 * should switch to a full async pagination engine.
 */

/**
 * The D1 document store implementation lives in `@vultro/docstore-d1`; core only keeps
 * the deployment snapshot persistence and structural types, and re-exports them here to
 * keep existing callers compatible.
 */
export { AsyncCachedDocumentStore } from "./async-cached-store.ts";
