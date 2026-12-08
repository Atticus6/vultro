/**
 * ============================================================================
 * Minimal structural type for async SQL (D1 / local SQLite adapter)
 * ============================================================================
 *
 * Only the D1 APIs actually used by file metadata persistence are declared here;
 * Cloudflare D1, Bun SQL, and the node:sqlite adapter are structurally compatible with
 * it. The structural definition lives inside core to avoid a dependency cycle between
 * Storage backend packages and core.
 */

export interface StorageD1ResultLike<T = unknown> {
  results?: T[];
}

export interface StorageD1PreparedStatementLike {
  bind(...values: unknown[]): StorageD1PreparedStatementLike;
  all<T = Record<string, unknown>>(): Promise<StorageD1ResultLike<T>>;
  run(): Promise<unknown>;
}

export interface StorageD1DatabaseLike {
  prepare(sql: string): StorageD1PreparedStatementLike;
  batch?(statements: StorageD1PreparedStatementLike[]): Promise<unknown>;
}
