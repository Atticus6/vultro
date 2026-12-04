/**
 * ============================================================================
 * 文档存储接口
 * ============================================================================
 *
 * core 的查询 / 事务构建器只依赖这个接口；具体实现位于各 docstore 包：
 *
 * - `@vultro/docstore-sqlite`：DO SQLite / 原生 SQLite 同步引擎；
 * - `@vultro/docstore-d1`：D1 缓存与分片；
 * - `@vultro/docstore-postgres` / `-mysql`：外部 SQL 适配。
 */

import type { IndexInfo, SearchIndexInfo, TableInfo, VectorIndexInfo } from "./schema.ts";

/** 运行时中的文档形状：Convex 文档 = 用户字段 + `_id` + `_creationTime`。 */
export interface Doc {
  _id: string;
  _creationTime: number;
  [key: string]: unknown;
}

/** 一次待提交的文档写入。patch 在事务内已经合并成完整的 put。 */
export type PendingWrite =
  | { kind: "put"; tableNumber: number; id: string; doc: Doc; before?: Doc }
  | { kind: "delete"; tableNumber: number; id: string; before: Doc };

/** 一条文档变更历史。 */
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
 * 文档存储接口。
 *
 * 只包含查询 / 事务构建器与 Runtime 真正调用的方法；实现方负责 SQL /
 * 缓存 / 异步队列等细节。
 */
export interface DocumentStore {
  /** 持久化 schema 表与索引；必须在第一次读写前调用。 */
  initialize(): void;
  /** 持久化 schema 后创建 / 返回动态表。 */
  createTable(name: string): TableInfo;
  /** 当前提交版本号。 */
  readonly commitTs: number;
  /** 分配下一个提交版本号。 */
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
  /** 异步后端在 flush 时使用；同步 SQLite 实现可以为空。 */
  commitAsync?(writes: Iterable<PendingWrite>, timestamp: number): Promise<void>;
}
