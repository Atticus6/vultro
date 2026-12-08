/**
 * ============================================================================
 * Document store interface
 * ============================================================================
 *
 * core's query / transaction builders depend only on this interface; implementations live
 * in the docstore packages:
 *
 * - `@vultro/docstore-sqlite`: DO SQLite / native SQLite sync engine;
 * - `@vultro/docstore-d1`: D1 caching and sharding;
 * - `@vultro/docstore-postgres` / `-mysql`: external SQL adapters.
 */

import type { IndexInfo, SearchIndexInfo, TableInfo, VectorIndexInfo } from "./schema.ts";

/** Document shape at runtime: a Convex document = user fields + `_id` + `_creationTime`. */
export interface Doc {
  _id: string;
  _creationTime: number;
  [key: string]: unknown;
}

/** A pending document write. The patch has already been merged into a complete put inside the transaction. */
export type PendingWrite =
  | { kind: "put"; tableNumber: number; id: string; doc: Doc; before?: Doc }
  | { kind: "delete"; tableNumber: number; id: string; before: Doc };

/** A document change history entry. */
export interface HistoryEntry {
  seq: number;
  commitTs: number;
  tableNumber: number;
  tableName: string;
  docId: string;
  op: "insert" | "update" | "delete";
  before: unknown;
  after: unknown;
}

/**
 * Document storage interface.
 *
 * Contains only the methods actually called by query / transaction builders and the
 * Runtime; implementations own SQL / caching / async queues, and other details.
 */
export interface DocumentStore {
  /** Persists schema tables and indexes; must be called before the first read or write. */
  initialize(): void;
  /** Persist the schema, then create / return the dynamic table. */
  createTable(name: string): TableInfo;
  /** The current commit's version number. */
  readonly commitTs: number;
  /** Assigns the next commit version number. */
  nextCommitTs(): number;
  getTable(name: string): TableInfo;
  getTableByNumber(number: number): TableInfo | undefined;
  findTable(name: string): TableInfo | undefined;
  get(table: TableInfo, id: string): Doc | null;
  count(table: TableInfo): number;
  listHistory(options?: {
    limit?: number;
    offset?: number;
    table?: string;
    op?: "insert" | "update" | "delete";
    docId?: string;
    minTime?: number;
    maxTime?: number;
  }): {
    entries: HistoryEntry[];
    total: number;
    limit: number;
    offset: number;
  };
  countHistory(): number;
  scan(table: TableInfo): Doc[];
  findIndexDocIds(
    table: TableInfo,
    index: IndexInfo,
    field: string,
    value: unknown,
  ): Set<string>;
  allIndexDocIds(table: TableInfo, index: IndexInfo): Set<string>;
  searchDocIds(
    table: TableInfo,
    index: SearchIndexInfo,
    tokens: string[],
    filters: Array<{ field: string; valueJson: string }>,
  ): Set<string> | null;
  vectorEntries(
    table: TableInfo,
    index: VectorIndexInfo,
  ): Array<{ docId: string; vector: number[]; bytes: number }> | null;
  commit(writes: Iterable<PendingWrite>, timestamp: number): void;
  /** Used by async backends during flush; may be empty for the synchronous SQLite implementation. */
  commitAsync?(writes: Iterable<PendingWrite>, timestamp: number): Promise<void>;
}
