/**
 * ============================================================================
 * Sharded D1 document store
 * ============================================================================
 *
 * `runtime-cf` supports a sharded docstore; this module implements a sharding
 * layer compatible with `AsyncCachedDocumentStore`:
 *
 * - each shard is a separate D1 database;
 * - documents are routed to a shard by a stable hash of their ID;
 * - single-document get / write touches exactly one shard;
 * - full-table scan / search / vector queries merge all shards;
 * - cross-shard mutations are not atomic transactions (an inherent limit of
 *   sharded storage), so commits run per shard in parallel; writes that need
 *   strong atomicity should stay within a single shard.
 *
 * The schema is cloned for every shard so each D1 database can create tables
 * and allocate table numbers independently.
 */

import type { D1DatabaseLike } from "@vultro/core/d1";
import { AsyncCachedDocumentStore } from "@vultro/core";
import type { Doc, HistoryEntry, PendingWrite } from "@vultro/core";
import type {
  IndexInfo,
  SchemaInfo,
  SearchIndexInfo,
  TableInfo,
  VectorIndexInfo,
} from "@vultro/core/schema-info";

/** Stable FNV-1a hash; the same document ID always maps to the same shard. */
function hashShard(id: string, shards: number): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % shards;
}

/** Deep-copy the schema index maps so shards never share mutable metadata. */
function cloneSchema(schema: SchemaInfo): SchemaInfo {
  const tables = new Map<string, TableInfo>();
  for (const [name, table] of schema.tables) {
    tables.set(name, {
      ...table,
      indexes: new Map(table.indexes),
      searchIndexes: table.searchIndexes ? new Map(table.searchIndexes) : undefined,
      vectorIndexes: table.vectorIndexes ? new Map(table.vectorIndexes) : undefined,
    });
  }
  return { tables, order: [...schema.order] };
}

/** Sharded document store that matches the D1AsyncStoreLike surface. */
export class ShardedAsyncDocumentStore {
  readonly isAsync = true;
  private readonly stores: AsyncCachedDocumentStore[];

  constructor(schema: SchemaInfo, databases: D1DatabaseLike[]) {
    if (databases.length === 0) {
      throw new Error("Sharded docstore requires at least one D1 database");
    }
    this.stores = databases.map(
      (database) => new AsyncCachedDocumentStore(cloneSchema(schema), database),
    );
  }

  /** Number of shards, exposed for the dashboard and tests. */
  get shardCount(): number {
    return this.stores.length;
  }

  /** Document count of a single shard. */
  shardSize(shard: number): number {
    return this.stores[shard]?.documentCount() ?? 0;
  }

  /** Pick the shard for a document ID. */
  shardForId(id: string): number {
    return hashShard(id, this.stores.length);
  }

  get commitTs(): number {
    return this.stores[0]!.commitTs;
  }

  nextCommitTs(): number {
    return this.stores[0]!.nextCommitTs();
  }

  getTable(name: string): TableInfo {
    return this.stores[0]!.getTable(name);
  }

  findTable(name: string): TableInfo | undefined {
    return this.stores[0]!.findTable(name);
  }

  getTableByNumber(number: number): TableInfo | undefined {
    return this.stores[0]!.getTableByNumber(number);
  }

  get(table: TableInfo, id: string): Doc | null {
    return this.stores[this.shardForId(id)]!.get(table, id);
  }

  scan(table: TableInfo): Doc[] {
    return this.stores.flatMap((store) => store.scan(table));
  }

  /** Document count of one table across all shards. */
  count(table: TableInfo): number {
    return this.stores.reduce((sum, store) => sum + store.count(table), 0);
  }

  async getAsync(table: TableInfo, id: string): Promise<Doc | null> {
    return this.stores[this.shardForId(id)]!.getAsync(table, id);
  }

  async scanAsync(table: TableInfo): Promise<Doc[]> {
    const results = await Promise.all(this.stores.map((store) => store.scanAsync(table)));
    return results.flat();
  }

  async commitAsync(writes: Iterable<PendingWrite>, timestamp: number): Promise<void> {
    const groups = new Map<number, PendingWrite[]>();
    for (const write of writes) {
      const shard = this.shardForId(write.id);
      const group = groups.get(shard) ?? [];
      group.push(write);
      groups.set(shard, group);
    }
    await Promise.all(
      [...groups].map(([shard, group]) =>
        this.stores[shard]!.commitAsync(group, timestamp),
      ),
    );
  }

  async searchDocIds(
    table: TableInfo,
    index: SearchIndexInfo,
    tokens: string[],
    filters: Array<{ field: string; valueJson: string }>,
  ): Promise<Set<string> | null> {
    const results = await Promise.all(
      this.stores.map((store) => store.searchDocIds(table, index, tokens, filters)),
    );
    // Fall back to a scan when any shard has no index yet, so we never return
    // incomplete results.
    if (results.some((result) => result === null)) return null;
    const union = new Set<string>();
    for (const result of results) {
      for (const id of result!) union.add(id);
    }
    return union;
  }

  async vectorEntries(
    table: TableInfo,
    index: VectorIndexInfo,
  ): Promise<Array<{ docId: string; vector: number[]; bytes: number }> | null> {
    const results = await Promise.all(
      this.stores.map((store) => store.vectorEntries(table, index)),
    );
    if (results.some((result) => result === null)) return null;
    return results.flatMap((result) => result!);
  }

  findIndexDocIds(
    table: TableInfo,
    index: IndexInfo,
    field: string,
    value: unknown,
  ): Set<string> {
    const union = new Set<string>();
    for (const store of this.stores) {
      for (const id of store.findIndexDocIds(table, index, field, value)) {
        union.add(id);
      }
    }
    return union;
  }

  allIndexDocIds(table: TableInfo, index: IndexInfo): Set<string> {
    const union = new Set<string>();
    for (const store of this.stores) {
      for (const id of store.allIndexDocIds(table, index)) union.add(id);
    }
    return union;
  }

  createTable(name: string): TableInfo {
    // Each shard owns its own schema clone, so create the table on every shard
    // to persist the allocated table number.
    const tables = this.stores.map((store) => store.createTable(name));
    return tables[0]!;
  }

  async load(): Promise<void> {
    await Promise.all(this.stores.map((store) => store.load()));
  }

  async flush(): Promise<void> {
    await Promise.all(this.stores.map((store) => store.flush()));
  }

  async listHistoryAsync(
    options: Parameters<AsyncCachedDocumentStore["listHistoryAsync"]>[0] = {},
  ): Promise<{
    entries: HistoryEntry[];
    total: number;
    limit: number;
    offset: number;
  }> {
    const results = await Promise.all(
      this.stores.map((store) => store.listHistoryAsync(options)),
    );
    const entries = results
      .flatMap((result) => result.entries)
      .sort((a, b) => b.commitTs - a.commitTs || b.seq - a.seq)
      .slice(options.offset ?? 0, (options.offset ?? 0) + (options.limit ?? 50));
    return {
      entries,
      total: results.reduce((sum, result) => sum + result.total, 0),
      limit: options.limit ?? 50,
      offset: options.offset ?? 0,
    };
  }

  countHistory(): number {
    return this.stores.reduce((sum, store) => sum + store.countHistory(), 0);
  }

  documentCount(): number {
    return this.stores.reduce((sum, store) => sum + store.documentCount(), 0);
  }
}
