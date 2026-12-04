/**
 * ============================================================================
 * SQLite 文档存储实现（`@vultro/docstore-sqlite`）
 * ============================================================================
 *
 * 这是 `@vultro/core` 的默认文档存储引擎，代码归属 SQLite 后端包；core 只
 * 定义 `DocumentStore` 接口与查询 / 事务构建器，通过 `@vultro/core/database`
 * 重新导出本类以保持兼容。
 *
 * 依赖 core 的 schema 解析、值编码、搜索 / 向量索引和最小 SQL 接口；这些
 * 都是平台无关的共享模块，不包含任何运行时适配代码。
 */

import { convexToJson, jsonToConvex, validateDocument } from "@vultro/core/values";
import {
  getTable,
  type IndexInfo,
  type SchemaInfo,
  type SearchIndexInfo,
  type TableInfo,
  type VectorIndexInfo,
} from "@vultro/core/schema-info";
import {
  decodeVector,
  documentVector,
  encodeVector,
  vectorBytes,
} from "@vultro/core/vector";
import { decodeDocumentId, newDocumentId } from "@vultro/core/id-codec";
import { searchEntryFor, searchTokenPrefixUpperBound } from "@vultro/core/search";
import type { SqlExecutor, SqlValue } from "@vultro/core/sql";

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

/** SQLite 中保存文档的列。`data` 是 Convex JSON 编码后的字符串。 */
interface DocumentRow {
  id: string;
  creation_time: number;
  data: string;
}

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

interface HistoryRow {
  seq: number;
  commit_ts: number;
  table_number: number;
  table_name: string;
  doc_id: string;
  op: string;
  before_json: string | null;
  after_json: string | null;
}

function rowToHistory(row: HistoryRow): HistoryEntry {
  return {
    seq: Number(row.seq),
    commitTs: Number(row.commit_ts),
    tableNumber: Number(row.table_number),
    tableName: row.table_name,
    docId: row.doc_id,
    op: row.op === "insert" || row.op === "delete" ? row.op : "update",
    before: row.before_json ? JSON.parse(row.before_json) : null,
    after: row.after_json ? JSON.parse(row.after_json) : null,
  };
}

/** SQLite 中保存索引条目的列。 */
interface IndexEntryRow {
  doc_id: string;
}

const META_COMMIT_TS = "commit_ts";

/** 动态表的默认虚拟索引；与 readSchema 的规则保持一致。 */
function virtualIndexes(): Map<string, IndexInfo> {
  return new Map([
    [
      "by_creation_time",
      { name: "by_creation_time", fields: ["_creationTime"], virtual: true },
    ],
    ["by_id", { name: "by_id", fields: ["_id"], virtual: true }],
  ]);
}

export class DocumentStore {
  private commitTimestamp = 0;
  private initialized = false;

  constructor(
    private readonly sql: SqlExecutor,
    private readonly schema: SchemaInfo,
  ) {}

  /**
   * 初始化数据库：建表、分配稳定的表号、补建索引。
   *
   * 该方法必须幂等：Durable Object 可能在任意时刻重新启动，
   * 每次构造都会执行一次 `initialize()`，但不能破坏已有数据。
   */
  initialize(): void {
    if (this.initialized) return;

    // ---------- 基础表结构 ----------
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS _vultro_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS _vultro_tables (
        name TEXT PRIMARY KEY,
        number INTEGER NOT NULL UNIQUE,
        created_at REAL NOT NULL
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS _vultro_documents (
        table_number INTEGER NOT NULL,
        id TEXT NOT NULL,
        creation_time REAL NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (table_number, id)
      )
    `);
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS _vultro_documents_creation
      ON _vultro_documents (table_number, creation_time, id)
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS _vultro_index_entries (
        table_number INTEGER NOT NULL,
        index_name TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        field TEXT NOT NULL,
        value_json TEXT NOT NULL,
        PRIMARY KEY (table_number, index_name, doc_id, field)
      )
    `);
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS _vultro_index_lookup
      ON _vultro_index_entries (table_number, index_name, field, value_json, doc_id)
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS _vultro_index_meta (
        table_number INTEGER NOT NULL,
        index_name TEXT NOT NULL,
        fields_json TEXT NOT NULL,
        PRIMARY KEY (table_number, index_name)
      )
    `);
    // 全文搜索倒排索引：docs 保存原始搜索文本，tokens 保存 token 前缀，
    // filters 保存 filterFields 的等值条件。派生数据在启动时按 schema
    // 自动补建 / 重建。
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS _vultro_search_docs (
        table_number INTEGER NOT NULL,
        index_name TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        search_text TEXT NOT NULL,
        PRIMARY KEY (table_number, index_name, doc_id)
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS _vultro_search_tokens (
        table_number INTEGER NOT NULL,
        index_name TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        token TEXT NOT NULL,
        PRIMARY KEY (table_number, index_name, doc_id, token)
      )
    `);
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS _vultro_search_token_lookup
      ON _vultro_search_tokens (table_number, index_name, token, doc_id)
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS _vultro_search_filters (
        table_number INTEGER NOT NULL,
        index_name TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        field TEXT NOT NULL,
        value_json TEXT NOT NULL,
        PRIMARY KEY (table_number, index_name, doc_id, field)
      )
    `);
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS _vultro_search_filter_lookup
      ON _vultro_search_filters (table_number, index_name, field, value_json, doc_id)
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS _vultro_search_meta (
        table_number INTEGER NOT NULL,
        index_name TEXT NOT NULL,
        search_field TEXT NOT NULL,
        filter_fields_json TEXT NOT NULL,
        PRIMARY KEY (table_number, index_name)
      )
    `);
    // 本地向量索引：保存规范化后的向量 JSON，查询时计算 cosine similarity。
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS _vultro_vector_entries (
        table_number INTEGER NOT NULL,
        index_name TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        vector_json TEXT NOT NULL,
        PRIMARY KEY (table_number, index_name, doc_id)
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS _vultro_vector_meta (
        table_number INTEGER NOT NULL,
        index_name TEXT NOT NULL,
        vector_field TEXT NOT NULL,
        dimensions INTEGER NOT NULL,
        filter_fields_json TEXT NOT NULL,
        PRIMARY KEY (table_number, index_name)
      )
    `);
    // 文档变更历史：dashboard History 页与排障用。
    // 只保留最近 20000 条，避免日志无限增长。
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS _vultro_history (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        commit_ts REAL NOT NULL,
        table_number INTEGER NOT NULL,
        table_name TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        op TEXT NOT NULL,
        before_json TEXT,
        after_json TEXT
      )
    `);
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS _vultro_history_commit
      ON _vultro_history (commit_ts DESC, seq DESC)
    `);

    // ---------- 提交时间戳 ----------
    // Convex 用提交时间戳同时充当 `_creationTime` 和同步协议里的版本号。
    // 这里把它持久化，保证 DO 重启后版本号仍然单调递增。
    const metaRows = this.sql.exec<{ value: string }>(
      `SELECT value FROM _vultro_meta WHERE key = ?`,
      META_COMMIT_TS,
    );
    if (metaRows[0]) {
      this.commitTimestamp = Number(metaRows[0].value);
    } else {
      this.commitTimestamp = Date.now();
      this.sql.exec(
        `INSERT INTO _vultro_meta (key, value) VALUES (?, ?)`,
        META_COMMIT_TS,
        String(this.commitTimestamp),
      );
    }

    // ---------- 表号分配 ----------
    // 表号会编码进文档 ID，因此必须稳定且唯一。
    // 新表按 schema 中的声明顺序分配，已有表保持原表号。
    const existingRows = this.sql.exec<{ name: string; number: number }>(
      `SELECT name, number FROM _vultro_tables`,
    );
    const existing = new Map(existingRows.map((row) => [row.name, row.number]));
    // 动态 createTable 创建的表没有写在 schema.ts 里；从持久化元数据恢复，
    // 这样重启后数据仍然可查询。
    for (const row of existingRows) {
      if (this.schema.tables.has(row.name)) continue;
      this.schema.tables.set(row.name, {
        name: row.name,
        number: Number(row.number),
        indexes: virtualIndexes(),
      });
      this.schema.order.push(row.name);
    }
    let nextNumber = Math.max(0, ...existing.values()) + 1;

    for (const tableName of this.schema.order) {
      const table = this.schema.tables.get(tableName)!;
      let number = existing.get(tableName);
      if (number === undefined) {
        number = nextNumber++;
        this.sql.exec(
          `INSERT INTO _vultro_tables (name, number, created_at) VALUES (?, ?, ?)`,
          tableName,
          number,
          Date.now(),
        );
      }
      table.number = number;
    }

    // ---------- 索引补建 ----------
    // 索引条目是纯派生数据。如果索引定义发生变化（字段列表不同），
    // 直接把该索引下的条目全部删除并重建，避免出现“半新半旧”的索引。
    for (const table of this.schema.tables.values()) {
      for (const index of table.indexes.values()) {
        if (index.virtual) continue;
        this.ensureIndex(table, index);
      }
      for (const index of table.searchIndexes?.values() ?? []) {
        this.ensureSearchIndex(table, index);
      }
      for (const index of table.vectorIndexes?.values() ?? []) {
        this.ensureVectorIndex(table, index);
      }
    }

    this.initialized = true;
  }

  /**
   * 运行时创建一张动态表（官方 dashboard 的 Create Table）。
   *
   * 表定义只包含虚拟索引，文档不经过 schema validator；持久化在
   * `_vultro_tables`，重启后 `initialize()` 会自动恢复。
   */
  createTable(name: string): TableInfo {
    const tableName = name.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tableName)) {
      throw new Error(`Invalid table name "${name}"`);
    }
    const existing = this.schema.tables.get(tableName);
    if (existing) return existing;
    const number =
      Math.max(0, ...[...this.schema.tables.values()].map((table) => table.number)) + 1;
    const table: TableInfo = { name: tableName, number, indexes: virtualIndexes() };
    this.schema.tables.set(tableName, table);
    this.schema.order.push(tableName);
    this.sql.exec(
      `INSERT OR IGNORE INTO _vultro_tables (name, number, created_at) VALUES (?, ?, ?)`,
      tableName,
      number,
      Date.now(),
    );
    return table;
  }

  /** 当前最新提交时间戳。 */
  get commitTs(): number {
    return this.commitTimestamp;
  }

  /**
   * 为下一次 mutation 预留提交时间戳。
   *
   * 使用 `max(上一次 + 1, 当前时间)` 而不是单纯 `Date.now()`：
   * - 同一毫秒内连续提交也能得到严格递增的版本号；
   * - 同步协议要求版本号单调，否则客户端会认为数据“倒流”。
   */
  nextCommitTs(): number {
    this.commitTimestamp = Math.max(this.commitTimestamp + 1, Date.now());
    return this.commitTimestamp;
  }

  getTable(name: string): TableInfo {
    return getTable(this.schema, name);
  }

  getTableByNumber(number: number): TableInfo | undefined {
    for (const table of this.schema.tables.values()) {
      if (table.number === number) return table;
    }
    return undefined;
  }

  /** 按表名查找表；不存在时返回 undefined（校验器用它做软检查）。 */
  findTable(name: string): TableInfo | undefined {
    return this.schema.tables.get(name);
  }

  /** 读取单个已提交文档；不存在时返回 null。 */
  get(table: TableInfo, id: string): Doc | null {
    const rows = this.sql.exec<DocumentRow>(
      `SELECT id, creation_time, data FROM _vultro_documents
       WHERE table_number = ? AND id = ?`,
      table.number,
      id,
    );
    const row = rows[0];
    if (!row) return null;
    return {
      ...(jsonToConvex(JSON.parse(row.data)) as Record<string, unknown>),
      _id: row.id,
      _creationTime: row.creation_time,
    } as Doc;
  }

  /** 统计表内文档数量（dashboard / analytics 使用）。 */
  count(table: TableInfo): number {
    const rows = this.sql.exec<{ count: number }>(
      `SELECT COUNT(*) AS count FROM _vultro_documents WHERE table_number = ?`,
      table.number,
    );
    return Number(rows[0]?.count ?? 0);
  }

  /**
   * 文档变更历史（dashboard History 页）。
   *
   * `before` / `after` 使用与 dashboard 表数据相同的 Convex JSON 编码，
   * 前端可以直接展示。
   */
  listHistory(
    options: {
      limit?: number;
      offset?: number;
      table?: string;
      op?: "insert" | "update" | "delete";
      docId?: string;
      minTime?: number;
      maxTime?: number;
    } = {},
  ): {
    entries: HistoryEntry[];
    total: number;
    limit: number;
    offset: number;
  } {
    const where: string[] = [];
    const params: SqlValue[] = [];
    if (options.table) {
      where.push("table_name = ?");
      params.push(options.table);
    }
    if (options.op) {
      where.push("op = ?");
      params.push(options.op);
    }
    if (options.docId) {
      where.push("doc_id = ?");
      params.push(options.docId);
    }
    if (options.minTime !== undefined) {
      where.push("commit_ts >= ?");
      params.push(options.minTime);
    }
    if (options.maxTime !== undefined) {
      where.push("commit_ts <= ?");
      params.push(options.maxTime);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const totalRows = this.sql.exec<{ total: number }>(
      `SELECT COUNT(*) AS total FROM _vultro_history ${whereSql}`,
      ...params,
    );
    const total = Number(totalRows[0]?.total ?? 0);
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
    const offset = Math.max(0, options.offset ?? 0);
    const rows = this.sql.exec<HistoryRow>(
      `SELECT * FROM _vultro_history ${whereSql}
       ORDER BY commit_ts DESC, seq DESC
       LIMIT ? OFFSET ?`,
      ...params,
      limit,
      offset,
    );
    return { entries: rows.map(rowToHistory), total, limit, offset };
  }

  countHistory(): number {
    const rows = this.sql.exec<{ total: number }>(
      `SELECT COUNT(*) AS total FROM _vultro_history`,
    );
    return Number(rows[0]?.total ?? 0);
  }

  /** 扫描整张表（按创建时间排序）。 */
  scan(table: TableInfo): Doc[] {
    const rows = this.sql.exec<DocumentRow>(
      `SELECT id, creation_time, data FROM _vultro_documents
       WHERE table_number = ?`,
      table.number,
    );
    return rows.map((row) => ({
      ...(jsonToConvex(JSON.parse(row.data)) as Record<string, unknown>),
      _id: row.id,
      _creationTime: row.creation_time,
    })) as Doc[];
  }

  /**
   * 通过索引找到与某个字段值相等的文档 ID 集合。
   *
   * 注意：这里只负责「等值」候选集；范围条件与排序会在查询执行器里
   * 用 Convex 的值比较规则完成，保证 null / number / string / bytes
   * 的排序语义与 Convex 一致。
   */
  findIndexDocIds(
    table: TableInfo,
    index: IndexInfo,
    field: string,
    value: unknown,
  ): Set<string> {
    const encoded = JSON.stringify(convexToJson(value === undefined ? null : value));
    const rows = this.sql.exec<IndexEntryRow>(
      `SELECT doc_id FROM _vultro_index_entries
       WHERE table_number = ? AND index_name = ? AND field = ? AND value_json = ?`,
      table.number,
      index.name,
      field,
      encoded,
    );
    return new Set(rows.map((row) => row.doc_id));
  }

  /** 取出某个索引下的所有文档 ID（用于没有等值条件、只有范围条件的查询）。 */
  allIndexDocIds(table: TableInfo, index: IndexInfo): Set<string> {
    const rows = this.sql.exec<IndexEntryRow>(
      `SELECT doc_id FROM _vultro_index_entries
       WHERE table_number = ? AND index_name = ?`,
      table.number,
      index.name,
    );
    return new Set(rows.map((row) => row.doc_id));
  }

  /**
   * 原子提交一批写入。
   *
   * 优先使用 Durable Object 提供的 `transactionSync`；测试适配器则退化为
   * 标准 SQL `BEGIN IMMEDIATE / COMMIT / ROLLBACK`。
   */
  commit(writes: Iterable<PendingWrite>, timestamp: number): void {
    const writeList = [...writes];
    const apply = () => {
      for (const write of writeList) {
        if (write.kind === "delete") {
          this.sql.exec(
            `DELETE FROM _vultro_documents WHERE table_number = ? AND id = ?`,
            write.tableNumber,
            write.id,
          );
          this.sql.exec(
            `DELETE FROM _vultro_index_entries WHERE table_number = ? AND doc_id = ?`,
            write.tableNumber,
            write.id,
          );
          const deleteTable = this.getTableByNumber(write.tableNumber);
          if (deleteTable) {
            this.deleteSearchEntries(deleteTable, write.id);
            this.deleteVectorEntries(deleteTable, write.id);
          }
          continue;
        }

        const table = this.getTableByNumber(write.tableNumber);
        const data = JSON.stringify(convexToJson(write.doc));
        this.sql.exec(
          `INSERT INTO _vultro_documents (table_number, id, creation_time, data)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (table_number, id) DO UPDATE SET
             creation_time = excluded.creation_time,
             data = excluded.data`,
          write.tableNumber,
          write.id,
          write.doc._creationTime,
          data,
        );

        // 重建该文档在所有索引中的条目。先删后插可以避免字段被删除后
        // 索引里残留旧值。
        this.sql.exec(
          `DELETE FROM _vultro_index_entries WHERE table_number = ? AND doc_id = ?`,
          write.tableNumber,
          write.id,
        );
        if (table) {
          this.deleteSearchEntries(table, write.id);
          this.deleteVectorEntries(table, write.id);
          for (const index of table.searchIndexes?.values() ?? []) {
            this.insertSearchEntry(table, index, write.doc);
          }
          for (const index of table.vectorIndexes?.values() ?? []) {
            this.insertVectorEntry(table, index, write.doc);
          }
          for (const index of table.indexes.values()) {
            if (index.virtual) continue;
            for (const field of index.fields) {
              this.sql.exec(
                `INSERT INTO _vultro_index_entries
                   (table_number, index_name, doc_id, field, value_json)
                 VALUES (?, ?, ?, ?, ?)`,
                write.tableNumber,
                index.name,
                write.id,
                field,
                JSON.stringify(convexToJson(fieldValue(write.doc, field) ?? null)),
              );
            }
          }
        }
      }

      // 文档变更历史与数据、版本号在同一个事务里写入：
      // mutation 回滚时历史也不会留下记录。
      for (const write of writeList) {
        const table = this.getTableByNumber(write.tableNumber);
        const op = write.kind === "put" ? (write.before ? "update" : "insert") : "delete";
        this.sql.exec(
          `INSERT INTO _vultro_history
             (commit_ts, table_number, table_name, doc_id, op, before_json, after_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          timestamp,
          write.tableNumber,
          table?.name ?? String(write.tableNumber),
          write.id,
          op,
          write.before ? JSON.stringify(convexToJson(write.before)) : null,
          write.kind === "put" ? JSON.stringify(convexToJson(write.doc)) : null,
        );
      }

      // 控制历史表大小，只保留最近 20000 条。
      const historyCount = Number(
        this.sql.exec<{ total: number }>(
          `SELECT COUNT(*) AS total FROM _vultro_history`,
        )[0]?.total ?? 0,
      );
      if (historyCount > 20_000) {
        this.sql.exec(
          `DELETE FROM _vultro_history WHERE seq IN (
             SELECT seq FROM _vultro_history ORDER BY seq ASC LIMIT ?
           )`,
          historyCount - 20_000,
        );
      }

      // 版本号与数据写入必须处于同一个事务中，否则崩溃后可能出现
      // “数据已写入、版本号没更新”的不一致。
      this.sql.exec(
        `INSERT INTO _vultro_meta (key, value) VALUES (?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
        META_COMMIT_TS,
        String(timestamp),
      );
    };

    if (this.sql.transactionSync) {
      this.sql.transactionSync(apply);
    } else {
      this.sql.exec("BEGIN IMMEDIATE");
      try {
        apply();
        this.sql.exec("COMMIT");
      } catch (error) {
        this.sql.exec("ROLLBACK");
        throw error;
      }
    }
    this.commitTimestamp = timestamp;
  }

  /** 删除一条文档在所有搜索索引中的条目。 */
  private deleteSearchEntries(table: TableInfo, docId: string): void {
    for (const index of table.searchIndexes?.values() ?? []) {
      this.sql.exec(
        `DELETE FROM _vultro_search_docs
         WHERE table_number = ? AND index_name = ? AND doc_id = ?`,
        table.number,
        index.name,
        docId,
      );
      this.sql.exec(
        `DELETE FROM _vultro_search_tokens
         WHERE table_number = ? AND index_name = ? AND doc_id = ?`,
        table.number,
        index.name,
        docId,
      );
      this.sql.exec(
        `DELETE FROM _vultro_search_filters
         WHERE table_number = ? AND index_name = ? AND doc_id = ?`,
        table.number,
        index.name,
        docId,
      );
    }
  }

  /** 写入一条文档的搜索文本、token 和 filter 条目。 */
  private insertSearchEntry(table: TableInfo, index: SearchIndexInfo, doc: Doc): void {
    const entry = searchEntryFor(index, doc);
    this.sql.exec(
      `INSERT OR REPLACE INTO _vultro_search_docs
         (table_number, index_name, doc_id, search_text)
       VALUES (?, ?, ?, ?)`,
      table.number,
      index.name,
      doc._id,
      entry.text,
    );
    for (const token of entry.tokens) {
      this.sql.exec(
        `INSERT OR REPLACE INTO _vultro_search_tokens
           (table_number, index_name, doc_id, token)
         VALUES (?, ?, ?, ?)`,
        table.number,
        index.name,
        doc._id,
        token,
      );
    }
    for (const filter of entry.filters) {
      this.sql.exec(
        `INSERT OR REPLACE INTO _vultro_search_filters
           (table_number, index_name, doc_id, field, value_json)
         VALUES (?, ?, ?, ?, ?)`,
        table.number,
        index.name,
        doc._id,
        filter.field,
        filter.valueJson,
      );
    }
  }

  /**
   * 确保搜索索引与 schema 声明一致。
   *
   * 搜索字段或 filterFields 变化时清空并重建；否则保留已有倒排表。
   */
  private ensureSearchIndex(table: TableInfo, index: SearchIndexInfo): void {
    const filterFieldsJson = JSON.stringify(index.filterFields);
    const meta = this.sql.exec<{
      search_field: string;
      filter_fields_json: string;
    }>(
      `SELECT search_field, filter_fields_json FROM _vultro_search_meta
       WHERE table_number = ? AND index_name = ?`,
      table.number,
      index.name,
    )[0];
    if (
      meta &&
      meta.search_field === index.searchField &&
      meta.filter_fields_json === filterFieldsJson
    ) {
      return;
    }

    this.sql.exec(
      `DELETE FROM _vultro_search_docs WHERE table_number = ? AND index_name = ?`,
      table.number,
      index.name,
    );
    this.sql.exec(
      `DELETE FROM _vultro_search_tokens WHERE table_number = ? AND index_name = ?`,
      table.number,
      index.name,
    );
    this.sql.exec(
      `DELETE FROM _vultro_search_filters WHERE table_number = ? AND index_name = ?`,
      table.number,
      index.name,
    );
    this.sql.exec(
      `INSERT INTO _vultro_search_meta
         (table_number, index_name, search_field, filter_fields_json)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (table_number, index_name) DO UPDATE SET
         search_field = excluded.search_field,
         filter_fields_json = excluded.filter_fields_json`,
      table.number,
      index.name,
      index.searchField,
      filterFieldsJson,
    );
    for (const doc of this.scan(table)) {
      this.insertSearchEntry(table, index, doc);
    }
  }

  /**
   * 通过倒排索引查候选文档 ID。
   *
   * 返回 null 表示索引元数据不存在（例如刚升级 schema 尚未补建），调用方
   * 应回退到文档扫描，保证正确性。
   */
  searchDocIds(
    table: TableInfo,
    index: SearchIndexInfo,
    tokens: string[],
    filters: Array<{ field: string; valueJson: string }>,
  ): Set<string> | null {
    const meta = this.sql.exec<{ table_number: number }>(
      `SELECT table_number FROM _vultro_search_meta
       WHERE table_number = ? AND index_name = ?`,
      table.number,
      index.name,
    )[0];
    if (!meta) return null;

    let ids: Set<string> | null = null;
    const intersect = (next: Set<string>) => {
      if (ids === null) ids = next;
      else ids = new Set([...ids].filter((id) => next.has(id)));
    };

    if (tokens.length === 0) {
      const rows = this.sql.exec<{ doc_id: string }>(
        `SELECT doc_id FROM _vultro_search_docs
         WHERE table_number = ? AND index_name = ?`,
        table.number,
        index.name,
      );
      intersect(new Set(rows.map((row) => row.doc_id)));
    } else {
      for (const token of tokens) {
        const rows = this.sql.exec<{ doc_id: string }>(
          `SELECT doc_id FROM _vultro_search_tokens
           WHERE table_number = ? AND index_name = ? AND token >= ? AND token < ?`,
          table.number,
          index.name,
          token,
          searchTokenPrefixUpperBound(token),
        );
        intersect(new Set(rows.map((row) => row.doc_id)));
      }
    }

    for (const filter of filters) {
      const rows = this.sql.exec<{ doc_id: string }>(
        `SELECT doc_id FROM _vultro_search_filters
         WHERE table_number = ? AND index_name = ? AND field = ? AND value_json = ?`,
        table.number,
        index.name,
        filter.field,
        filter.valueJson,
      );
      intersect(new Set(rows.map((row) => row.doc_id)));
    }
    return ids ?? new Set();
  }

  /** 删除一条文档在所有向量索引中的条目。 */
  private deleteVectorEntries(table: TableInfo, docId: string): void {
    for (const index of table.vectorIndexes?.values() ?? []) {
      this.sql.exec(
        `DELETE FROM _vultro_vector_entries
         WHERE table_number = ? AND index_name = ? AND doc_id = ?`,
        table.number,
        index.name,
        docId,
      );
    }
  }

  /** 写入一条文档的向量条目；字段缺失或维度不符时跳过。 */
  private insertVectorEntry(table: TableInfo, index: VectorIndexInfo, doc: Doc): void {
    const vector = documentVector(index, doc);
    if (!vector) return;
    this.sql.exec(
      `INSERT OR REPLACE INTO _vultro_vector_entries
         (table_number, index_name, doc_id, vector_json)
       VALUES (?, ?, ?, ?)`,
      table.number,
      index.name,
      doc._id,
      encodeVector(vector),
    );
  }

  /** 确保向量索引与 schema 声明一致；维度或字段变化时重建。 */
  private ensureVectorIndex(table: TableInfo, index: VectorIndexInfo): void {
    const filterFieldsJson = JSON.stringify(index.filterFields);
    const meta = this.sql.exec<{
      vector_field: string;
      dimensions: number;
      filter_fields_json: string;
    }>(
      `SELECT vector_field, dimensions, filter_fields_json FROM _vultro_vector_meta
       WHERE table_number = ? AND index_name = ?`,
      table.number,
      index.name,
    )[0];
    if (
      meta &&
      meta.vector_field === index.vectorField &&
      Number(meta.dimensions) === index.dimensions &&
      meta.filter_fields_json === filterFieldsJson
    ) {
      return;
    }

    this.sql.exec(
      `DELETE FROM _vultro_vector_entries WHERE table_number = ? AND index_name = ?`,
      table.number,
      index.name,
    );
    this.sql.exec(
      `INSERT INTO _vultro_vector_meta
         (table_number, index_name, vector_field, dimensions, filter_fields_json)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (table_number, index_name) DO UPDATE SET
         vector_field = excluded.vector_field,
         dimensions = excluded.dimensions,
         filter_fields_json = excluded.filter_fields_json`,
      table.number,
      index.name,
      index.vectorField,
      index.dimensions,
      filterFieldsJson,
    );
    for (const doc of this.scan(table)) {
      this.insertVectorEntry(table, index, doc);
    }
  }

  /**
   * 读取持久化向量条目；返回 null 表示索引尚未建立，调用方回退到扫描。
   */
  vectorEntries(
    table: TableInfo,
    index: VectorIndexInfo,
  ): Array<{ docId: string; vector: number[]; bytes: number }> | null {
    const meta = this.sql.exec<{ table_number: number }>(
      `SELECT table_number FROM _vultro_vector_meta
       WHERE table_number = ? AND index_name = ?`,
      table.number,
      index.name,
    )[0];
    if (!meta) return null;
    const rows = this.sql.exec<{ doc_id: string; vector_json: string }>(
      `SELECT doc_id, vector_json FROM _vultro_vector_entries
       WHERE table_number = ? AND index_name = ?`,
      table.number,
      index.name,
    );
    const entries: Array<{ docId: string; vector: number[]; bytes: number }> = [];
    for (const row of rows) {
      const vector = decodeVector(row.vector_json, index.dimensions);
      if (!vector) continue;
      entries.push({ docId: row.doc_id, vector, bytes: vectorBytes(vector) });
    }
    return entries;
  }

  /** 如果索引不存在或字段定义变化，重建索引条目。 */
  private ensureIndex(table: TableInfo, index: IndexInfo): void {
    const fieldsJson = JSON.stringify(index.fields);
    const meta = this.sql.exec<{ fields_json: string }>(
      `SELECT fields_json FROM _vultro_index_meta
       WHERE table_number = ? AND index_name = ?`,
      table.number,
      index.name,
    )[0];

    if (meta && meta.fields_json === fieldsJson) return;

    this.sql.exec(
      `DELETE FROM _vultro_index_entries WHERE table_number = ? AND index_name = ?`,
      table.number,
      index.name,
    );
    this.sql.exec(
      `INSERT INTO _vultro_index_meta (table_number, index_name, fields_json)
       VALUES (?, ?, ?)
       ON CONFLICT (table_number, index_name) DO UPDATE SET fields_json = excluded.fields_json`,
      table.number,
      index.name,
      fieldsJson,
    );

    const docs = this.scan(table);
    for (const doc of docs) {
      for (const field of index.fields) {
        this.sql.exec(
          `INSERT OR REPLACE INTO _vultro_index_entries
             (table_number, index_name, doc_id, field, value_json)
           VALUES (?, ?, ?, ?, ?)`,
          table.number,
          index.name,
          doc._id,
          field,
          JSON.stringify(convexToJson(fieldValue(doc, field) ?? null)),
        );
      }
    }
  }
}

/** 读取索引字段；系统字段直接从文档上取。 */
export function fieldValue(doc: Doc, field: string): unknown {
  if (field === "_id") return doc._id;
  if (field === "_creationTime") return doc._creationTime;
  let current: unknown = doc;
  for (const part of field.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}
