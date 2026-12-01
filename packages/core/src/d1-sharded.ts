/**
 * ============================================================================
 * Sharded D1 文档存储
 * ============================================================================
 *
 * `runtime-cf` 支持 sharded docstore；这里实现一个与 `D1CachedDocumentStore`
 * 兼容的分片层：
 *
 * - 每个 shard 是独立的 D1 database；
 * - 文档按 ID 的稳定哈希路由到某个 shard；
 * - 单文档 get / 写入只命中一个 shard；
 * - 全表 scan / search / vector 查询合并所有 shard；
 * - 跨 shard 的 mutation 不是原子事务（分片存储的固有限制），提交按 shard
 *   并行执行；需要强原子的写入应留在单个 shard。
 *
 * schema 会为每个 shard 克隆一份，保证每个 D1 独立完成建表和编号。
 */

import type { D1DatabaseLike } from "./d1.ts";
import { D1CachedDocumentStore } from "./d1.ts";
import type {
  Doc,
  HistoryEntry,
  PendingWrite,
} from "./database.ts";
import type {
  IndexInfo,
  SchemaInfo,
  SearchIndexInfo,
  TableInfo,
  VectorIndexInfo,
} from "./schema.ts";

/** 稳定 FNV-1a 哈希；同一文档 ID 永远落到同一 shard。 */
function hashShard(id: string, shards: number): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % shards;
}

/** 深拷贝 schema 的索引 Map，避免各 shard 共享可变元数据。 */
function cloneSchema(schema: SchemaInfo): SchemaInfo {
  const tables = new Map<string, TableInfo>();
  for (const [name, table] of schema.tables) {
    tables.set(name, {
      ...table,
      indexes: new Map(table.indexes),
      searchIndexes: table.searchIndexes
        ? new Map(table.searchIndexes)
        : undefined,
      vectorIndexes: table.vectorIndexes
        ? new Map(table.vectorIndexes)
        : undefined,
    });
  }
  return { tables, order: [...schema.order] };
}

/** 与 D1AsyncStoreLike 对齐的分片文档存储。 */
export class ShardedAsyncDocumentStore {
  readonly isAsync = true;
  private readonly stores: D1CachedDocumentStore[];

  constructor(schema: SchemaInfo, databases: D1DatabaseLike[]) {
    if (databases.length === 0) {
      throw new Error("Sharded docstore requires at least one D1 database");
    }
    this.stores = databases.map(
      (database) => new D1CachedDocumentStore(cloneSchema(schema), database),
    );
  }

  /** shard 数量，供 dashboard / 测试观察。 */
  get shardCount(): number {
    return this.stores.length;
  }

  /** 某个 shard 的文档数量。 */
  shardSize(shard: number): number {
    return this.stores[shard]?.documentCount() ?? 0;
  }

  /** 根据文档 ID 选择 shard。 */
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

  /** 当前所有 shard 中某张表的文档数。 */
  count(table: TableInfo): number {
    return this.stores.reduce((sum, store) => sum + store.count(table), 0);
  }

  async getAsync(table: TableInfo, id: string): Promise<Doc | null> {
    return this.stores[this.shardForId(id)]!.getAsync(table, id);
  }

  async scanAsync(table: TableInfo): Promise<Doc[]> {
    const results = await Promise.all(
      this.stores.map((store) => store.scanAsync(table)),
    );
    return results.flat();
  }

  async commitAsync(
    writes: Iterable<PendingWrite>,
    timestamp: number,
  ): Promise<void> {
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
      this.stores.map((store) =>
        store.searchDocIds(table, index, tokens, filters),
      ),
    );
    // 任一 shard 尚未建立索引就回退到扫描，避免返回不完整结果。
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
  ): Promise<
    Array<{ docId: string; vector: number[]; bytes: number }> | null
  > {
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
    // 每个 shard 各自持有 schema 克隆；必须逐个建表并持久化表号。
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
    options: Parameters<D1CachedDocumentStore["listHistoryAsync"]>[0] = {},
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
