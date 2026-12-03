import {
  compareValuesSafe,
  convexToJson,
  jsonToConvex,
  validateDocument,
} from "./values.ts";
import {
  getIndex,
  getSearchIndex,
  getTable,
  type IndexInfo,
  type SchemaInfo,
  type TableInfo,
} from "./schema.ts";
import {
  compareSearchResults,
  matchSearchDocument,
  searchEntryFor,
  searchFiltersFor,
  searchTokenPrefixUpperBound,
  searchTokensForTerm,
  SearchIndexBuilder,
  type SearchQuery,
} from "./search.ts";
import type { SearchIndexInfo, VectorIndexInfo } from "./schema.ts";
import { decodeVector, documentVector, encodeVector, vectorBytes } from "./vector.ts";
import { decodeDocumentId, newDocumentId } from "./id-codec.ts";
import type { SqlExecutor, SqlValue } from "./sql.ts";

/**
 * ============================================================================
 * 文档存储 / 事务 / 查询执行器
 * ============================================================================
 *
 * 这一层是整套运行时的“数据库内核”，职责与 Convex 服务端的文档存储保持一致：
 *
 * 1. 文档以「表号 + 文档 ID」为主键存储在 SQLite 中；
 * 2. 每个文档都带有 Convex 的系统字段 `_id` 与 `_creationTime`；
 * 3. 索引以「索引名 + 文档 ID + 字段 + 编码后的值」的形式落地，便于做等值查找；
 * 4. 一次 mutation 产生的所有写入先进入内存 overlay，提交时再原子落库；
 * 5. 事务内可以读取到尚未提交的写入（read-your-writes），这与 Convex 的语义一致。
 *
 * 之所以采用「内存 overlay + 提交时统一落库」：
 * - 用户函数是异步的，直接开一个长事务会占用 SQLite 锁；
 * - Overlay 让 `ctx.db.insert/query/get` 在同一个 mutation 里看到一致的结果；
 * - 提交阶段只做同步 SQL，因此可以安全地使用 Durable Object 的
 *   `storage.transactionSync`，保证多条文档与索引的写入要么全部成功、要么全部回滚。
 */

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

/**
 * 文档存储。
 *
 * 只依赖一个极小的 `SqlExecutor` 接口，因此同一份代码既可以跑在
 * Cloudflare Durable Object SQLite 上，也可以在 Bun 测试里跑 `bun:sqlite`。
 */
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

/**
 * 写事务。
 *
 * - 所有写入先进入 `overlay`，读取时优先命中 overlay；
 * - `commit()` 时统一生成 SQL 写入，一次性落库；
 * - 事务失败时直接把对象丢弃即可，不需要显式回滚。
 */
/**
 * 可共享的事务状态。
 *
 * 跨组件调用必须和外层 mutation 共用 overlay / writes，才能做到
 * 「组件写入随顶层事务一起提交或回滚」。fork 出来的子事务只是把
 * `store` 换成组件的 scoped store，overlay / writes 仍然指向同一份数据。
 */
export interface TransactionSharedState {
  overlay: Map<
    string,
    { tableNumber: number; tableName: string; id: string; doc: Doc | null }
  >;
  writes: Map<string, PendingWrite>;
}

export class Transaction {
  readonly isAsync = false;
  private readonly overlay: TransactionSharedState["overlay"];
  private readonly writes: TransactionSharedState["writes"];
  readonly shared: TransactionSharedState;
  /** 事务内读取 / 写入统计，供官方 dashboard 的 usageStats 展示。 */
  private readDocuments = 0;
  private readBytes = 0;
  private writeDocuments = 0;
  private writeBytes = 0;
  private textIndexQueryBytes = 0;
  private vectorIndexReadQueryBytes = 0;

  constructor(
    readonly store: DocumentStore,
    readonly commitTs: number,
    readonly readOnly = false,
    shared?: TransactionSharedState,
  ) {
    this.shared = shared ?? { overlay: new Map(), writes: new Map() };
    this.overlay = this.shared.overlay;
    this.writes = this.shared.writes;
  }

  /** 把表名解析成表号，供 `v.id(...)` 校验使用。 */
  private get validationContext() {
    return {
      tableNumber: (tableName: string) => this.store.findTable(tableName)?.number,
    };
  }

  private key(tableNumber: number, id: string): string {
    return `${tableNumber}:${id}`;
  }

  /** 单条文档的近似序列化大小；返回 0 而不是抛错，统计不应该影响主流程。 */
  private documentBytes(doc: Doc | null): number {
    if (!doc) return 0;
    try {
      return JSON.stringify(doc).length;
    } catch {
      return 0;
    }
  }

  private countRead(doc: Doc | null): void {
    if (!doc) return;
    this.readDocuments += 1;
    this.readBytes += this.documentBytes(doc);
  }

  /** 当前事务的 usage 统计；Runtime 会把它写进 ExecutionLog。 */
  usageStats(): {
    readDocuments: number;
    readBytes: number;
    writeDocuments: number;
    writeBytes: number;
    textIndexQueryBytes: number;
    vectorIndexReadQueryBytes: number;
  } {
    return {
      readDocuments: this.readDocuments,
      readBytes: this.readBytes,
      writeDocuments: this.writeDocuments,
      writeBytes: this.writeBytes,
      textIndexQueryBytes: this.textIndexQueryBytes,
      vectorIndexReadQueryBytes: this.vectorIndexReadQueryBytes,
    };
  }

  /** 把 fork 子事务的用量合并回父事务，确保执行日志不会漏计组件读写。 */
  mergeUsage(other: {
    usageStats(): {
      readDocuments: number;
      readBytes: number;
      writeDocuments: number;
      writeBytes: number;
      textIndexQueryBytes: number;
      vectorIndexReadQueryBytes: number;
    };
  }): void {
    const usage = other.usageStats();
    this.readDocuments += usage.readDocuments;
    this.readBytes += usage.readBytes;
    this.writeDocuments += usage.writeDocuments;
    this.writeBytes += usage.writeBytes;
    this.textIndexQueryBytes += usage.textIndexQueryBytes;
    this.vectorIndexReadQueryBytes += usage.vectorIndexReadQueryBytes;
  }

  /** 记录一次搜索查询实际读取的搜索字段字节数（供 searchQueryGb 计量）。 */
  countTextIndexQuery(bytes: number): void {
    this.textIndexQueryBytes += bytes;
  }

  /** 记录一次向量查询实际读取的向量字节数。 */
  countVectorIndexQuery(bytes: number): void {
    this.vectorIndexReadQueryBytes += bytes;
  }

  /** 读取文档（含未提交写入）。 */
  get(tableName: string, id: string): Doc | null {
    const table = this.store.getTable(tableName);
    const pending = this.overlay.get(this.key(table.number, id));
    if (pending) {
      this.countRead(pending.doc);
      return pending.doc;
    }
    const doc = this.store.get(table, id);
    this.countRead(doc);
    return doc;
  }

  /** 通过 ID 反查表并读取。对应 `ctx.db.get(id)` 的新版 API。 */
  getById(id: string): Doc | null {
    const decoded = decodeDocumentId(id);
    const table = this.store.getTableByNumber(decoded.tableNumber);
    if (!table) {
      throw new Error(
        `Document ID belongs to an unknown table (number ${decoded.tableNumber})`,
      );
    }
    return this.get(table.name, id);
  }

  /**
   * 扫描整张表并合并 overlay：
   * - 已提交文档如果被覆盖，使用 overlay 中的版本；
   * - overlay 中新增的文档需要补进来；
   * - overlay 中删除的文档需要剔除。
   */
  scan(tableName: string): Doc[] {
    const table = this.store.getTable(tableName);
    const merged = new Map<string, Doc>();
    for (const doc of this.store.scan(table)) merged.set(doc._id, doc);
    for (const entry of this.overlay.values()) {
      if (entry.tableNumber !== table.number) continue;
      if (entry.doc === null) merged.delete(entry.id);
      else merged.set(entry.id, entry.doc);
    }
    const docs = [...merged.values()];
    for (const doc of docs) this.countRead(doc);
    return docs;
  }

  insert(tableName: string, document: Record<string, unknown>): string {
    this.assertWritable();
    const table = this.store.getTable(tableName);
    if (!document || typeof document !== "object" || Array.isArray(document)) {
      throw new Error(`Insert into "${tableName}" expects a document object`);
    }
    if ("_id" in document || "_creationTime" in document) {
      throw new Error(
        `Cannot insert system fields (_id, _creationTime) into "${tableName}"; they are managed by the database`,
      );
    }
    const id = newDocumentId(table.number);
    const doc: Doc = {
      ...document,
      _id: id,
      _creationTime: this.commitTs,
    };
    validateDocument(table.validator, doc, table.name, this.validationContext);
    this.setOverlay(table, id, doc);
    this.writes.set(`${table.number}:${id}`, {
      kind: "put",
      tableNumber: table.number,
      id,
      doc,
    });
    return id;
  }

  patch(tableName: string, id: string, patch: Record<string, unknown>): void {
    this.assertWritable();
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new Error(`Patch on "${tableName}" expects a partial document object`);
    }
    if ("_id" in patch || "_creationTime" in patch) {
      throw new Error("Cannot patch system fields (_id, _creationTime)");
    }
    const table = this.store.getTable(tableName);
    const current = this.get(tableName, id);
    if (!current) {
      throw new Error(`Document ${id} not found in table "${tableName}"`);
    }
    const next: Doc = { ...current };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete next[key];
      else next[key] = value;
    }
    next._id = id;
    next._creationTime = current._creationTime;
    validateDocument(table.validator, next, table.name, this.validationContext);
    this.setOverlay(table, id, next);
    const key = `${table.number}:${id}`;
    const previous = this.writes.get(key);
    // 同一事务内 insert 后再 patch：保留最初的 before（undefined），
    // 否则历史会把它记成 update 一条并不存在的已提交文档。
    const before = previous ? previous.before : current;
    this.writes.set(key, {
      kind: "put",
      tableNumber: table.number,
      id,
      doc: next,
      ...(before ? { before } : {}),
    });
  }

  replace(tableName: string, id: string, document: Record<string, unknown>): void {
    this.assertWritable();
    if (!document || typeof document !== "object" || Array.isArray(document)) {
      throw new Error(`Replace on "${tableName}" expects a document object`);
    }
    const table = this.store.getTable(tableName);
    const current = this.get(tableName, id);
    if (!current) {
      throw new Error(`Document ${id} not found in table "${tableName}"`);
    }
    // 与 Convex 对齐：`replace` 可能收到从 `ctx.db.get()` 直接传回的文档
    // （带 `_id` / `_creationTime`）。系统字段由存储层维护，这里忽略调用方
    // 传入的值，避免官方组件（例如 workflow / workpool）无法 replace。
    const { _id: _ignoredId, _creationTime: _ignoredCreationTime, ...fields } = document;
    const next: Doc = {
      ...fields,
      _id: id,
      _creationTime: current._creationTime,
    };
    validateDocument(table.validator, next, table.name, this.validationContext);
    this.setOverlay(table, id, next);
    const key = `${table.number}:${id}`;
    const previous = this.writes.get(key);
    const before = previous ? previous.before : current;
    this.writes.set(key, {
      kind: "put",
      tableNumber: table.number,
      id,
      doc: next,
      ...(before ? { before } : {}),
    });
  }

  /**
   * 还原一条快照文档：保留原始 `_id` / `_creationTime`。
   *
   * 只用于 deployment snapshot restore；普通用户写入仍然走 insert，
   * 由数据库生成 ID。会执行完整的 schema 校验。
   */
  restore(tableName: string, document: Record<string, unknown>): void {
    this.assertWritable();
    const table = this.store.getTable(tableName);
    const id = typeof document._id === "string" ? document._id : "";
    const creationTime = document._creationTime;
    if (!id || typeof creationTime !== "number") {
      throw new Error(
        `Snapshot document in "${tableName}" is missing _id or _creationTime`,
      );
    }
    const decoded = decodeDocumentId(id);
    if (decoded.tableNumber !== table.number) {
      throw new Error(
        `Snapshot document ${id} belongs to table number ${decoded.tableNumber}, expected ${table.number}`,
      );
    }
    validateDocument(table.validator, document, table.name, this.validationContext);
    const key = `${table.number}:${id}`;
    const previous = this.writes.get(key);
    const before = previous ? previous.before : (this.get(tableName, id) ?? undefined);
    this.setOverlay(table, id, document as Doc);
    this.writes.set(key, {
      kind: "put",
      tableNumber: table.number,
      id,
      doc: document as Doc,
      ...(before ? { before } : {}),
    });
  }

  delete(tableName: string, id: string): void {
    this.assertWritable();
    const table = this.store.getTable(tableName);
    const current = this.get(tableName, id);
    if (!current) {
      throw new Error(`Document ${id} not found in table "${tableName}"`);
    }
    const key = `${table.number}:${id}`;
    const previous = this.writes.get(key);
    // 同一事务内 insert 后 delete：净效果就是没有这条文档。
    if (previous?.kind === "put" && !previous.before) {
      this.writes.delete(key);
      this.overlay.delete(this.key(table.number, id));
      // 净效果不落库，但 delete 调用本身仍算一次文档写入。
      this.writeDocuments += 1;
      return;
    }
    this.setOverlay(table, id, null);
    this.writes.set(key, {
      kind: "delete",
      tableNumber: table.number,
      id,
      before: previous?.before ?? current,
    });
  }

  /**
   * 当前事务是否有未提交写入。
   *
   * 传入表名时只检查该表，避免「写 app 表」导致「读组件表」也放弃索引、
   * 退化成全表扫描。
   */
  hasPendingWrites(tableName?: string): boolean {
    if (!tableName) return this.overlay.size > 0;
    const table = this.store.getTable(tableName);
    for (const write of this.writes.values()) {
      if (write.tableNumber === table.number) return true;
    }
    return false;
  }

  /** 本次事务的写入集；提交后 Runtime 用它同步外部 Vectorize。 */
  pendingWrites(): PendingWrite[] {
    return [...this.writes.values()];
  }

  /** 把 overlay 与写入集真正提交到 SQLite。 */
  commit(): void {
    this.assertWritable();
    if (this.writes.size === 0) {
      // 即使没有写入也推进版本号，避免同步协议出现“空提交”时版本停滞。
      this.store.commit([], this.commitTs);
      return;
    }
    this.store.commit(this.writes.values(), this.commitTs);
  }

  private setOverlay(table: TableInfo, id: string, doc: Doc | null): void {
    this.writeDocuments += 1;
    this.writeBytes += this.documentBytes(doc);
    this.overlay.set(this.key(table.number, id), {
      tableNumber: table.number,
      tableName: table.name,
      id,
      doc,
    });
  }

  private assertWritable(): void {
    if (this.readOnly) {
      throw new Error("This context is read-only: queries cannot modify the database");
    }
  }
}

/**
 * ============================================================================
 * 查询构建器
 * ============================================================================
 *
 * 对齐 Convex 的链式查询 API：
 *
 * ```ts
 * await ctx.db
 *   .query("messages")
 *   .withIndex("by_channel", (q) => q.eq("channel", "general"))
 *   .order("desc")
 *   .take(20);
 * ```
 *
 * 执行策略：
 * 1. 有索引时，先用索引做等值收窄；
 * 2. 合并事务 overlay 后，在 JS 里用 `compareValues` 完成范围条件和排序；
 * 3. 这样能保证 Convex 的值排序语义（null < boolean < number < string ...）
 *    与官方实现一致，同时避免为每个索引组合生成复杂 SQL。
 */

export type ComparisonOp = "eq" | "neq" | "lt" | "lte" | "gt" | "gte";

export interface Constraint {
  field: string;
  op: ComparisonOp;
  value: unknown;
}

export type Expression =
  | { kind: "value"; value: unknown }
  | { kind: "field"; path: string }
  | { kind: "op"; op: ComparisonOp; left: Expression; right: Expression }
  | { kind: "and"; expressions: Expression[] }
  | { kind: "or"; expressions: Expression[] }
  | { kind: "not"; expression: Expression };

/** 索引范围构建器，对应 `withIndex(name, (q) => q.eq(...))` 里的 `q`。 */
export class IndexRangeBuilder {
  readonly constraints: Constraint[] = [];

  constructor(readonly index: IndexInfo) {}

  private assertField(field: string): void {
    if (!this.index.fields.includes(field)) {
      throw new Error(
        `Index "${this.index.name}" does not include field "${field}". Fields: ${this.index.fields.join(", ")}`,
      );
    }
  }

  eq(field: string, value: unknown): this {
    this.assertField(field);
    this.constraints.push({ field, op: "eq", value });
    return this;
  }

  gt(field: string, value: unknown): this {
    this.assertField(field);
    this.constraints.push({ field, op: "gt", value });
    return this;
  }

  gte(field: string, value: unknown): this {
    this.assertField(field);
    this.constraints.push({ field, op: "gte", value });
    return this;
  }

  lt(field: string, value: unknown): this {
    this.assertField(field);
    this.constraints.push({ field, op: "lt", value });
    return this;
  }

  lte(field: string, value: unknown): this {
    this.assertField(field);
    this.constraints.push({ field, op: "lte", value });
    return this;
  }
}

/** 过滤表达式构建器，对应 `.filter((q) => q.eq(q.field("x"), 1))` 里的 `q`。 */
export class FilterBuilder {
  field(path: string): Expression {
    return { kind: "field", path };
  }

  eq(left: unknown, right: unknown): Expression {
    return binary("eq", left, right);
  }

  neq(left: unknown, right: unknown): Expression {
    return binary("neq", left, right);
  }

  lt(left: unknown, right: unknown): Expression {
    return binary("lt", left, right);
  }

  lte(left: unknown, right: unknown): Expression {
    return binary("lte", left, right);
  }

  gt(left: unknown, right: unknown): Expression {
    return binary("gt", left, right);
  }

  gte(left: unknown, right: unknown): Expression {
    return binary("gte", left, right);
  }

  and(...expressions: Expression[]): Expression {
    return { kind: "and", expressions };
  }

  or(...expressions: Expression[]): Expression {
    return { kind: "or", expressions };
  }

  not(expression: Expression): Expression {
    return { kind: "not", expression };
  }
}

function binary(op: ComparisonOp, left: unknown, right: unknown): Expression {
  return {
    kind: "op",
    op,
    left: toExpression(left),
    right: toExpression(right),
  };
}

function toExpression(value: unknown): Expression {
  if (
    typeof value === "object" &&
    value !== null &&
    "kind" in value &&
    ((value as { kind?: string }).kind === "value" ||
      (value as { kind?: string }).kind === "field" ||
      (value as { kind?: string }).kind === "op" ||
      (value as { kind?: string }).kind === "and" ||
      (value as { kind?: string }).kind === "or" ||
      (value as { kind?: string }).kind === "not")
  ) {
    return value as Expression;
  }
  return { kind: "value", value };
}

export function evaluateExpression(expression: Expression, doc: Doc): unknown {
  switch (expression.kind) {
    case "value":
      return expression.value;
    case "field":
      return fieldValue(doc, expression.path);
    case "op": {
      const left = evaluateExpression(expression.left, doc);
      const right = evaluateExpression(expression.right, doc);
      const compared = compareValuesSafe(left, right);
      switch (expression.op) {
        case "eq":
          return compared === 0;
        case "neq":
          return compared !== 0;
        case "lt":
          return compared < 0;
        case "lte":
          return compared <= 0;
        case "gt":
          return compared > 0;
        case "gte":
          return compared >= 0;
      }
      return false;
    }
    case "and":
      return expression.expressions.every((item) =>
        Boolean(evaluateExpression(item, doc)),
      );
    case "or":
      return expression.expressions.some((item) =>
        Boolean(evaluateExpression(item, doc)),
      );
    case "not":
      return !evaluateExpression(expression.expression, doc);
  }
}

/** 分页参数，与 Convex 的 `PaginationOptions` 对齐。 */
export interface PaginationOptions {
  numItems: number;
  cursor: string | null;
}

export interface PaginationResult<T> {
  page: T[];
  isDone: boolean;
  continueCursor: string;
}

/** 查询结果消费方式。 */
export class QueryBuilder {
  private index?: IndexInfo;
  private search?: SearchQuery;
  private constraints: Constraint[] = [];
  private filterExpression?: Expression;
  private orderDirection: "asc" | "desc" = "asc";

  constructor(
    private readonly tx: Transaction,
    private readonly tableName: string,
  ) {}

  private clone(): QueryBuilder {
    const next = new QueryBuilder(this.tx, this.tableName);
    next.index = this.index;
    next.search = this.search;
    next.constraints = [...this.constraints];
    next.filterExpression = this.filterExpression;
    next.orderDirection = this.orderDirection;
    return next;
  }

  /**
   * 选择全文搜索索引。
   *
   * 与 `withIndex` 互斥；调用后会清除普通索引范围条件。搜索条件由
   * `SearchIndexBuilder` 校验，避免使用未声明的字段。
   */
  withSearchIndex(
    indexName: string,
    range: (builder: SearchIndexBuilder) => SearchIndexBuilder | void,
  ): QueryBuilder {
    const table = this.tx.store.getTable(this.tableName);
    const index = getSearchIndex(table, indexName);
    const next = this.clone();
    next.index = undefined;
    next.constraints = [];
    const builder = new SearchIndexBuilder(index);
    range(builder);
    next.search = builder.build();
    return next;
  }

  /**
   * 选择索引并可选地构造范围条件。
   *
   * 与 Convex 一致：多次调用 `withIndex` 会覆盖前一次选择。
   */
  withIndex(
    indexName: string,
    range?: (builder: IndexRangeBuilder) => IndexRangeBuilder | void,
  ): QueryBuilder {
    const table = this.tx.store.getTable(this.tableName);
    const index = getIndex(table, indexName);
    const next = this.clone();
    next.index = index;
    next.constraints = [];
    if (range) {
      const builder = new IndexRangeBuilder(index);
      range(builder);
      next.constraints = [...builder.constraints];
    }
    return next;
  }

  /** 设置排序方向。 */
  order(direction: "asc" | "desc"): QueryBuilder {
    const next = this.clone();
    next.orderDirection = direction;
    return next;
  }

  /** 添加一个后置过滤条件。 */
  filter(predicate: (builder: FilterBuilder) => Expression | boolean): QueryBuilder {
    const next = this.clone();
    const result = predicate(new FilterBuilder());
    if (typeof result === "boolean") {
      next.filterExpression = { kind: "value", value: result };
    } else {
      next.filterExpression = result;
    }
    return next;
  }

  /** 返回全部结果。 */
  async collect(): Promise<Doc[]> {
    return this.execute();
  }

  /** 返回前 n 条结果。 */
  async take(n: number): Promise<Doc[]> {
    if (!Number.isInteger(n) || n < 0) {
      throw new Error(`take(n) expects a non-negative integer, got ${n}`);
    }
    return this.execute().slice(0, n);
  }

  /** 返回第一条结果，没有则返回 null。 */
  async first(): Promise<Doc | null> {
    return this.execute()[0] ?? null;
  }

  /**
   * 返回唯一一条结果。
   * - 0 条：返回 null（与 Convex 一致，方便"没有配置就创建默认值"）；
   * - 多条：抛错。
   */
  async unique(): Promise<Doc | null> {
    const results = this.execute();
    if (results.length > 1) {
      throw new Error(
        `unique() found multiple documents (${results.length}) in table "${this.tableName}"`,
      );
    }
    return results[0] ?? null;
  }

  /** 分页读取。 */
  async paginate(options: PaginationOptions): Promise<PaginationResult<Doc>> {
    if (!Number.isInteger(options.numItems) || options.numItems <= 0) {
      throw new Error(
        `paginate({ numItems }) must be a positive integer, got ${options.numItems}`,
      );
    }
    const all = this.execute();
    const start = options.cursor ? this.findCursorPosition(all, options.cursor) : 0;
    const page = all.slice(start, start + options.numItems);
    const last = page[page.length - 1];
    const isDone = start + page.length >= all.length;
    return {
      page,
      isDone,
      continueCursor: isDone || !last ? "" : this.encodeCursor(last),
    };
  }

  /** 支持 `for await (const doc of query)`。 */
  async *[Symbol.asyncIterator](): AsyncIterator<Doc> {
    for (const doc of this.execute()) yield doc;
  }

  // --------------------------------------------------------------------------
  // 内部执行逻辑
  // --------------------------------------------------------------------------

  private execute(): Doc[] {
    const table = this.tx.store.getTable(this.tableName);
    const index = this.index;

    // 全文搜索：优先走持久化倒排索引；事务内有未提交写入时回退到
    // 文档扫描，保证 read-your-writes。
    if (this.search) {
      let candidates: Doc[];
      const indexed = this.tx.hasPendingWrites(this.tableName)
        ? null
        : this.tx.store.searchDocIds(
            table,
            this.search.index,
            searchTokensForTerm(this.search.term),
            searchFiltersFor(this.search),
          );
      if (indexed) {
        candidates = [];
        for (const id of indexed) {
          const doc = this.tx.get(this.tableName, id);
          if (doc) candidates.push(doc);
        }
      } else {
        candidates = this.tx.scan(this.tableName);
      }

      const scored: Array<{ doc: Doc; score: number }> = [];
      let bytes = 0;
      for (const doc of candidates) {
        const result = matchSearchDocument(doc, this.search);
        bytes += result.bytes;
        if (result.matched) scored.push({ doc, score: result.score });
      }
      this.tx.countTextIndexQuery(bytes);
      let docs = scored.sort(compareSearchResults).map((entry) => entry.doc);
      if (this.filterExpression) {
        docs = docs.filter((doc) =>
          Boolean(evaluateExpression(this.filterExpression!, doc)),
        );
      }
      return docs;
    }

    let candidates: Doc[];

    if (index && !index.virtual && !this.tx.hasPendingWrites(this.tableName)) {
      // 只读查询：用索引做等值收窄。没有等值条件时退化为读取整个索引。
      const equalityConstraints = this.constraints.filter((item) => item.op === "eq");
      let ids: Set<string> | null = null;
      for (const constraint of equalityConstraints) {
        const matching = this.tx.store.findIndexDocIds(
          table,
          index,
          constraint.field,
          constraint.value,
        );
        ids = ids === null ? matching : intersect(ids, matching);
      }
      if (ids === null) ids = this.tx.store.allIndexDocIds(table, index);

      const byId = new Map<string, Doc>();
      for (const id of ids) {
        const doc = this.tx.get(this.tableName, id);
        if (doc) byId.set(id, doc);
      }
      candidates = [...byId.values()];
    } else {
      // 事务内存在未提交写入时，索引条目可能已经过时。
      // 直接扫描 overlay 合并后的完整表，保证 read-your-writes 语义正确。
      candidates = this.tx.scan(this.tableName);
    }

    // 索引约束在 JS 侧统一求值，保证 Convex 值排序语义。
    let results = candidates.filter((doc) =>
      this.constraints.every((constraint) =>
        compareConstraint(
          fieldValue(doc, constraint.field),
          constraint.op,
          constraint.value,
        ),
      ),
    );

    if (this.filterExpression) {
      results = results.filter((doc) =>
        Boolean(evaluateExpression(this.filterExpression!, doc)),
      );
    }

    results.sort((a, b) => this.compareDocs(a, b));
    if (this.orderDirection === "desc") results.reverse();
    return results;
  }

  private compareDocs(a: Doc, b: Doc): number {
    if (this.index) {
      for (const field of this.index.fields) {
        const compared = compareValuesSafe(fieldValue(a, field), fieldValue(b, field));
        if (compared !== 0) return compared;
      }
      // 与 Convex 一致：索引字段相同时用 `_creationTime` 做稳定 tiebreaker，
      // 最后才比较文档 ID。
      const byCreation = compareValuesSafe(a._creationTime, b._creationTime);
      if (byCreation !== 0) return byCreation;
    } else {
      const byCreation = compareValuesSafe(a._creationTime, b._creationTime);
      if (byCreation !== 0) return byCreation;
    }
    return compareValuesSafe(a._id, b._id);
  }

  private encodeCursor(doc: Doc): string {
    const payload = {
      index: this.index?.name ?? null,
      fields: this.index
        ? this.index.fields.map((field) => convexToJson(fieldValue(doc, field) ?? null))
        : [convexToJson(doc._creationTime)],
      creationTime: doc._creationTime,
      id: doc._id,
    };
    return base64Encode(JSON.stringify(payload));
  }

  private findCursorPosition(all: Doc[], cursor: string): number {
    let payload: {
      index: string | null;
      fields: unknown[];
      creationTime?: number;
      id: string;
    };
    try {
      payload = JSON.parse(base64Decode(cursor));
    } catch {
      throw new Error("Invalid pagination cursor");
    }
    // 搜索结果按相关度排序，游标不能按索引字段定位；直接按文档 ID
    // 找回位置，保证 `.paginate()` 在 search 查询上也能正确翻页。
    if (this.search) {
      const found = all.findIndex((doc) => doc._id === payload.id);
      return found === -1 ? all.length : found + 1;
    }
    const expectedIndex = this.index?.name ?? null;
    if (payload.index !== expectedIndex) {
      throw new Error("Pagination cursor was created for a different query");
    }
    const decodedFields = payload.fields.map((value) => jsonToConvex(value));
    const cursorDoc = {
      _id: payload.id,
      _creationTime:
        payload.creationTime ?? (this.index ? 0 : (decodedFields[0] as number)),
      ...(this.index
        ? Object.fromEntries(
            this.index.fields.map((field, i) => [field, decodedFields[i]]),
          )
        : {}),
    } as Doc;

    // `all` 已经按当前排序方向排好；游标定位必须把方向考虑进去，
    // 否则 desc 查询的翻页会从错误的位置继续。
    const direction = this.orderDirection === "desc" ? -1 : 1;
    const index = all.findIndex(
      (doc) => this.comparePosition(doc, cursorDoc) * direction > 0,
    );
    return index === -1 ? all.length : index;
  }

  private comparePosition(a: Doc, b: Doc): number {
    if (this.index) {
      for (const field of this.index.fields) {
        const compared = compareValuesSafe(fieldValue(a, field), fieldValue(b, field));
        if (compared !== 0) return compared;
      }
    }
    const byCreation = compareValuesSafe(a._creationTime, b._creationTime);
    if (byCreation !== 0) return byCreation;
    return compareValuesSafe(a._id, b._id);
  }
}

function intersect(a: Set<string>, b: Set<string>): Set<string> {
  const result = new Set<string>();
  for (const value of a) if (b.has(value)) result.add(value);
  return result;
}

export function compareConstraint(
  value: unknown,
  op: ComparisonOp,
  expected: unknown,
): boolean {
  const compared = compareValuesSafe(value, expected);
  switch (op) {
    case "eq":
      return compared === 0;
    case "neq":
      return compared !== 0;
    case "lt":
      return compared < 0;
    case "lte":
      return compared <= 0;
    case "gt":
      return compared > 0;
    case "gte":
      return compared >= 0;
  }
}

/**
 * 使用标准 Base64 编解码分页游标。
 *
 * `btoa` 只接受 Latin-1 字符，而游标里可能包含任意 Unicode 字符串，
 * 因此先按 UTF-8 编码再转 Base64，避免非 ASCII 文档字段导致翻页失败。
 */
function base64Encode(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64Decode(value: string): string {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/**
 * 组件作用域的 DocumentStore 包装器。
 *
 * Convex component 有独立的表命名空间，但共享同一个 Durable Object SQLite。
 * 这里把组件内的表名映射成 `<component>/<table>`，实际读写仍然委托给父
 * DocumentStore，从而复用同一把事务锁、同一个提交版本号和同步通知。
 */
export class ScopedDocumentStore {
  constructor(
    private readonly parent: DocumentStore,
    private readonly componentName: string,
  ) {}

  private scopedName(name: string): string {
    // `getTableByNumber` 返回的是已经带前缀的父表名；不要重复加前缀。
    return name.startsWith(`${this.componentName}/`)
      ? name
      : `${this.componentName}/${name}`;
  }

  getTable(name: string): TableInfo {
    return this.parent.getTable(this.scopedName(name));
  }

  findTable(name: string): TableInfo | undefined {
    return this.parent.findTable(this.scopedName(name));
  }

  getTableByNumber(number: number): TableInfo | undefined {
    return this.parent.getTableByNumber(number);
  }

  get(table: TableInfo, id: string): Doc | null {
    return this.parent.get(table, id);
  }

  scan(table: TableInfo): Doc[] {
    return this.parent.scan(table);
  }

  /**
   * 组件表的索引查询。
   *
   * QueryBuilder 直接调用 store 的索引方法；ScopedDocumentStore 只负责把
   * 表名映射到带组件前缀的物理表，索引条目本身仍然由父 store 维护。
   */
  findIndexDocIds(
    table: TableInfo,
    index: IndexInfo,
    field: string,
    value: unknown,
  ): Set<string> {
    return this.parent.findIndexDocIds(table, index, field, value);
  }

  /** 取出某个索引下的全部文档 ID（组件 scoped store 转发）。 */
  allIndexDocIds(table: TableInfo, index: IndexInfo): Set<string> {
    return this.parent.allIndexDocIds(table, index);
  }

  async getAsync(table: TableInfo, id: string): Promise<Doc | null> {
    const loader = this.parent as unknown as {
      getAsync?: (table: TableInfo, id: string) => Promise<Doc | null>;
    };
    return loader.getAsync ? loader.getAsync(table, id) : this.parent.get(table, id);
  }

  async scanAsync(table: TableInfo): Promise<Doc[]> {
    const loader = this.parent as unknown as {
      scanAsync?: (table: TableInfo) => Promise<Doc[]>;
    };
    return loader.scanAsync ? loader.scanAsync(table) : this.parent.scan(table);
  }

  async commitAsync(writes: Iterable<PendingWrite>, timestamp: number): Promise<void> {
    const writer = this.parent as unknown as {
      commitAsync?: (writes: Iterable<PendingWrite>, timestamp: number) => Promise<void>;
    };
    if (writer.commitAsync) return writer.commitAsync(writes, timestamp);
    this.parent.commit(writes, timestamp);
  }

  /** 组件 D1 向量索引：转发给父 store 的持久化向量表。 */
  async vectorEntries(
    table: TableInfo,
    index: VectorIndexInfo,
  ): Promise<Array<{ docId: string; vector: number[]; bytes: number }> | null> {
    const loader = this.parent as unknown as {
      vectorEntries?: (
        table: TableInfo,
        index: VectorIndexInfo,
      ) => Promise<Array<{ docId: string; vector: number[]; bytes: number }> | null>;
    };
    return loader.vectorEntries ? loader.vectorEntries(table, index) : null;
  }

  /** 组件 D1 搜索索引：转发给父 store 的持久化倒排表。 */
  async searchDocIds(
    table: TableInfo,
    index: SearchIndexInfo,
    tokens: string[],
    filters: Array<{ field: string; valueJson: string }>,
  ): Promise<Set<string> | null> {
    const loader = this.parent as unknown as {
      searchDocIds?: (
        table: TableInfo,
        index: SearchIndexInfo,
        tokens: string[],
        filters: Array<{ field: string; valueJson: string }>,
      ) => Promise<Set<string> | null>;
    };
    return loader.searchDocIds
      ? loader.searchDocIds(table, index, tokens, filters)
      : null;
  }

  get isAsync(): boolean {
    return Boolean((this.parent as unknown as { isAsync?: boolean }).isAsync);
  }

  count(table: TableInfo): number {
    return this.parent.count(table);
  }

  nextCommitTs(): number {
    return this.parent.nextCommitTs();
  }

  get commitTs(): number {
    return this.parent.commitTs;
  }

  commit(writes: Iterable<PendingWrite>, timestamp: number): void {
    this.parent.commit(writes, timestamp);
  }

  /** 父 store 已经初始化过；作用域包装器不需要重复建表。 */
  initialize(): void {}
}
