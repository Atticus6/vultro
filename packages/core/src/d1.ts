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
import {
  decodeVector,
  documentVector,
  encodeVector,
  vectorBytes,
} from "./vector.ts";
import { convexToJson, jsonToConvex } from "./values.ts";

/**
 * ============================================================================
 * D1 持久化后端
 * ============================================================================
 *
 * Cloudflare D1 是异步 SQL API，而 Vultro 的 DocumentStore 目前是同步的
 * DO SQLite 事务引擎。为了让生产部署拥有 D1 的跨实例 / 跨区域持久化能力，
 * 这里采用「D1 作为 deployment 系统记录，DO SQLite 作为事务缓存」的模式：
 *
 * - 每次提交后异步把完整 deployment 快照写入 D1；
 * - DO 冷启动时如果本地 SQLite 是空的，就从 D1 恢复；
 * - 快照与 History 页使用同一套格式，恢复仍然经过真实事务和 schema 校验。
 *
 * 这样不需要把整个查询引擎改成异步，又能在 DO 被驱逐 / 重建时从 D1 恢复。
 * 后续如果要把 DocumentStore 完全改成异步，可以替换这一层的同步缓存，
 * 但 `D1DeploymentStore` 的持久化格式和恢复逻辑可以保持不变。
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

/** D1 中的 deployment 快照表；同一把 key 只保留最新一份。 */
const TABLE = "_vultro_deployment_state";

/**
 * 把 deployment 快照读写到 D1。
 *
 * `key` 用于同一 D1 数据库承载多个 deployment 的情况；play 默认使用
 * `global`，与 DO 实例名一致。
 */
export class D1DeploymentStore {
  constructor(
    private readonly database: D1DatabaseLike,
    private readonly key = "global",
  ) {}

  /** 建表是幂等的；每次启动都可以安全调用。 */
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

  /** 写入 / 覆盖当前 deployment 快照。 */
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

  /** 读取最新快照；没有记录时返回 null。 */
  async load(): Promise<DeploymentSnapshot | null> {
    const row = await this.database
      .prepare(`SELECT id, version, updated_at, data FROM ${TABLE} WHERE id = ?`)
      .bind(this.key)
      .first<D1DeploymentRow>();
    if (!row) return null;
    return JSON.parse(row.data) as DeploymentSnapshot;
  }

  /** 只读取版本 / 大小等摘要，Dashboard 状态页使用。 */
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
 * D1 直连文档存储（内存读缓存 + 异步 D1 写入）
 * ============================================================================
 *
 * 真正的 Cloudflare D1 API 是异步的，而现有事务 / QueryBuilder 引擎是同步的。
 * 为了在不重写整个查询引擎的前提下让 Runtime 直接以 D1 为持久化后端，这里
 * 采用：
 *
 * - 用户 query / mutation 使用 `D1AsyncTransaction` + `D1AsyncQueryBuilder`
 *   直接异步读写 D1（见 d1-query.ts）；
 * - 这里的内存 Map 只是 Dashboard 的同步只读 mirror，不参与用户查询执行；
 * - 写入时同时更新 mirror 并批量发送到 D1；
 * - 写入失败时回滚 mirror，并让 mutation 抛错，保证不会返回未落库的结果。
 *
 * 这不是“把 DocumentStore 所有方法改成 async”，但数据不再经 DO SQLite
 * 中转：D1 就是文档系统记录，DO 只负责事务串行化。对中小型 deployment
 * 可以直接使用；超大数据集应改用完整的异步分页引擎。
 */

interface D1DocumentRow {
  table_number: number;
  id: string;
  creation_time: number;
  data: string;
}

interface D1HistoryRow {
  seq: number;
  commit_ts: number;
  table_number: number;
  table_name: string;
  doc_id: string;
  op: "insert" | "update" | "delete";
  before_json: string | null;
  after_json: string | null;
}

const DOCUMENTS_TABLE = "_vultro_documents";
const TABLES_TABLE = "_vultro_tables";

function dynamicIndexes(): Map<string, IndexInfo> {
  return new Map([
    ["by_creation_time", { name: "by_creation_time", fields: ["_creationTime"], virtual: true }],
    ["by_id", { name: "by_id", fields: ["_id"], virtual: true }],
  ]);
}
const HISTORY_TABLE = "_vultro_history";
const META_TABLE = "_vultro_meta";
const SEARCH_DOCS_TABLE = "_vultro_search_docs";
const SEARCH_TOKENS_TABLE = "_vultro_search_tokens";
const SEARCH_FILTERS_TABLE = "_vultro_search_filters";
const SEARCH_META_TABLE = "_vultro_search_meta";
const VECTOR_ENTRIES_TABLE = "_vultro_vector_entries";
const VECTOR_META_TABLE = "_vultro_vector_meta";

/**
 * 一个同步接口、D1 持久化的 DocumentStore 实现。
 *
 * 方法签名与 `DocumentStore` 对齐，因此 Runtime / QueryBuilder / components
 * 不需要改调用方式；只有 `load()` / `flush()` 是额外的异步生命周期方法。
 */
export class D1CachedDocumentStore {
  private readonly docMap = new Map<number, Map<string, Doc>>();
  private readonly history: HistoryRowInternal[] = [];
  private commitTimestamp = Date.now();
  private pending: Promise<void> = Promise.resolve();
  private nextHistorySeq = 1;

  constructor(
    private readonly schema: SchemaInfo,
    private readonly database: D1DatabaseLike,
  ) {
    // D1 store 不经过 DocumentStore.initialize()，在这里按 schema 顺序分配
    // 稳定表号；表号会编码进文档 ID，必须与 schema 声明顺序一致。
    schema.order.forEach((name, index) => {
      const table = schema.tables.get(name);
      if (!table) return;
      table.number = index + 1;
      this.docMap.set(table.number, new Map());
    });
  }

  /** DocumentStore 兼容：表结构在 load() 中创建。 */
  initialize(): void {}

  /** 从 D1 加载全部文档和历史；DO 冷启动时调用。 */
  async load(): Promise<void> {
    for (const map of this.docMap.values()) map.clear();
    this.history.length = 0;
    await this.database
      .prepare(
        `CREATE TABLE IF NOT EXISTS ${DOCUMENTS_TABLE} (
           table_number INTEGER NOT NULL,
           id TEXT NOT NULL,
           creation_time REAL NOT NULL,
           data TEXT NOT NULL,
           PRIMARY KEY (table_number, id)
         )`,
      )
      .run();
    await this.database
      .prepare(
        `CREATE INDEX IF NOT EXISTS ${DOCUMENTS_TABLE}_creation
         ON ${DOCUMENTS_TABLE} (table_number, creation_time, id)`,
      )
      .run();
    await this.database
      .prepare(
        `CREATE TABLE IF NOT EXISTS ${META_TABLE} (
           key TEXT PRIMARY KEY,
           value TEXT NOT NULL
         )`,
      )
      .run();
    await this.database
      .prepare(
        `CREATE TABLE IF NOT EXISTS ${TABLES_TABLE} (
           name TEXT PRIMARY KEY,
           number INTEGER NOT NULL,
           created_at REAL NOT NULL
         )`,
      )
      .run();
    await this.database
      .prepare(
        `CREATE TABLE IF NOT EXISTS ${HISTORY_TABLE} (
           seq INTEGER PRIMARY KEY AUTOINCREMENT,
           commit_ts REAL NOT NULL,
           table_number INTEGER NOT NULL,
           table_name TEXT NOT NULL,
           doc_id TEXT NOT NULL,
           op TEXT NOT NULL,
           before_json TEXT,
           after_json TEXT
         )`,
      )
      .run();
    // 与 SQLite 路径一致的持久化搜索倒排表。
    await this.database
      .prepare(
        `CREATE TABLE IF NOT EXISTS ${SEARCH_DOCS_TABLE} (
           table_number INTEGER NOT NULL,
           index_name TEXT NOT NULL,
           doc_id TEXT NOT NULL,
           search_text TEXT NOT NULL,
           PRIMARY KEY (table_number, index_name, doc_id)
         )`,
      )
      .run();
    await this.database
      .prepare(
        `CREATE TABLE IF NOT EXISTS ${SEARCH_TOKENS_TABLE} (
           table_number INTEGER NOT NULL,
           index_name TEXT NOT NULL,
           doc_id TEXT NOT NULL,
           token TEXT NOT NULL,
           PRIMARY KEY (table_number, index_name, doc_id, token)
         )`,
      )
      .run();
    await this.database
      .prepare(
        `CREATE INDEX IF NOT EXISTS ${SEARCH_TOKENS_TABLE}_lookup
         ON ${SEARCH_TOKENS_TABLE} (table_number, index_name, token, doc_id)`,
      )
      .run();
    await this.database
      .prepare(
        `CREATE TABLE IF NOT EXISTS ${SEARCH_FILTERS_TABLE} (
           table_number INTEGER NOT NULL,
           index_name TEXT NOT NULL,
           doc_id TEXT NOT NULL,
           field TEXT NOT NULL,
           value_json TEXT NOT NULL,
           PRIMARY KEY (table_number, index_name, doc_id, field)
         )`,
      )
      .run();
    await this.database
      .prepare(
        `CREATE INDEX IF NOT EXISTS ${SEARCH_FILTERS_TABLE}_lookup
         ON ${SEARCH_FILTERS_TABLE} (table_number, index_name, field, value_json, doc_id)`,
      )
      .run();
    await this.database
      .prepare(
        `CREATE TABLE IF NOT EXISTS ${SEARCH_META_TABLE} (
           table_number INTEGER NOT NULL,
           index_name TEXT NOT NULL,
           search_field TEXT NOT NULL,
           filter_fields_json TEXT NOT NULL,
           PRIMARY KEY (table_number, index_name)
         )`,
      )
      .run();
    await this.database
      .prepare(
        `CREATE TABLE IF NOT EXISTS ${VECTOR_ENTRIES_TABLE} (
           table_number INTEGER NOT NULL,
           index_name TEXT NOT NULL,
           doc_id TEXT NOT NULL,
           vector_json TEXT NOT NULL,
           PRIMARY KEY (table_number, index_name, doc_id)
         )`,
      )
      .run();
    await this.database
      .prepare(
        `CREATE TABLE IF NOT EXISTS ${VECTOR_META_TABLE} (
           table_number INTEGER NOT NULL,
           index_name TEXT NOT NULL,
           vector_field TEXT NOT NULL,
           dimensions INTEGER NOT NULL,
           filter_fields_json TEXT NOT NULL,
           PRIMARY KEY (table_number, index_name)
         )`,
      )
      .run();

    const tableRows = await this.database
      .prepare(`SELECT name, number FROM ${TABLES_TABLE}`)
      .all<{ name: string; number: number }>();
    const existing = new Map(
      (tableRows.results ?? []).map((row) => [row.name, Number(row.number)]),
    );
    let nextNumber = Math.max(0, ...existing.values()) + 1;
    for (const row of tableRows.results ?? []) {
      if (this.schema.tables.has(row.name)) continue;
      this.schema.tables.set(row.name, {
        name: row.name,
        number: Number(row.number),
        indexes: dynamicIndexes(),
      });
      this.schema.order.push(row.name);
    }
    for (const name of this.schema.order) {
      const table = this.schema.tables.get(name);
      if (!table) continue;
      let number = existing.get(name);
      if (number === undefined) {
        number = nextNumber++;
        await this.database
          .prepare(
            `INSERT INTO ${TABLES_TABLE} (name, number, created_at) VALUES (?, ?, ?)`,
          )
          .bind(name, number, Date.now())
          .run();
      }
      table.number = number;
    }
    this.docMap.clear();
    for (const table of this.schema.tables.values()) {
      this.docMap.set(table.number, new Map());
    }

    const rows = await this.database
      .prepare(
        `SELECT table_number, id, creation_time, data FROM ${DOCUMENTS_TABLE}`,
      )
      .all<D1DocumentRow>();
    for (const row of rows.results ?? []) {
      const table = this.getTableByNumber(Number(row.table_number));
      if (!table) continue;
      const doc = {
        ...(jsonToConvex(JSON.parse(row.data)) as Record<string, unknown>),
        _id: row.id,
        _creationTime: Number(row.creation_time),
      } as Doc;
      this.docMap.get(table.number)?.set(row.id, doc);
    }

    const meta = await this.database
      .prepare(`SELECT value FROM ${META_TABLE} WHERE key = ?`)
      .bind("commit_ts")
      .first<{ value: string }>();
    if (meta) {
      this.commitTimestamp = Math.max(this.commitTimestamp, Number(meta.value));
    } else {
      const max = await this.database
        .prepare(`SELECT MAX(creation_time) AS value FROM ${DOCUMENTS_TABLE}`)
        .first<{ value: number | null }>();
      if (max?.value) this.commitTimestamp = Number(max.value);
    }

    await this.ensureSearchIndexes();
    await this.ensureVectorIndexes();
  }

  /** 启动时按 schema 补建 / 重建 D1 本地向量索引。 */
  private async ensureVectorIndexes(): Promise<void> {
    const statements: D1PreparedStatementLike[] = [];
    for (const table of this.schema.tables.values()) {
      for (const index of table.vectorIndexes?.values() ?? []) {
        const filterFieldsJson = JSON.stringify(index.filterFields);
        const meta = await this.database
          .prepare(
            `SELECT vector_field, dimensions, filter_fields_json
             FROM ${VECTOR_META_TABLE}
             WHERE table_number = ? AND index_name = ?`,
          )
          .bind(table.number, index.name)
          .first<{
            vector_field: string;
            dimensions: number;
            filter_fields_json: string;
          }>();
        if (
          meta &&
          meta.vector_field === index.vectorField &&
          Number(meta.dimensions) === index.dimensions &&
          meta.filter_fields_json === filterFieldsJson
        ) {
          continue;
        }
        statements.push(
          this.database
            .prepare(
              `DELETE FROM ${VECTOR_ENTRIES_TABLE}
               WHERE table_number = ? AND index_name = ?`,
            )
            .bind(table.number, index.name),
          this.database
            .prepare(
              `INSERT INTO ${VECTOR_META_TABLE}
                 (table_number, index_name, vector_field, dimensions, filter_fields_json)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(table_number, index_name) DO UPDATE SET
                 vector_field = excluded.vector_field,
                 dimensions = excluded.dimensions,
                 filter_fields_json = excluded.filter_fields_json`,
            )
            .bind(
              table.number,
              index.name,
              index.vectorField,
              index.dimensions,
              filterFieldsJson,
            ),
        );
        for (const doc of this.docMap.get(table.number)?.values() ?? []) {
          this.pushVectorInsertStatement(table, index, doc, statements);
        }
      }
    }
    if (statements.length === 0) return;
    if (this.database.batch) await this.database.batch(statements);
    else for (const statement of statements) await statement.run();
  }

  /** 生成删除一条文档向量条目的语句。 */
  private pushVectorDeleteStatements(
    table: TableInfo,
    docId: string,
    statements: D1PreparedStatementLike[],
  ): void {
    for (const index of table.vectorIndexes?.values() ?? []) {
      statements.push(
        this.database
          .prepare(
            `DELETE FROM ${VECTOR_ENTRIES_TABLE}
             WHERE table_number = ? AND index_name = ? AND doc_id = ?`,
          )
          .bind(table.number, index.name, docId),
      );
    }
  }

  /** 生成写入一条文档向量条目的语句。 */
  private pushVectorInsertStatement(
    table: TableInfo,
    index: VectorIndexInfo,
    doc: Doc,
    statements: D1PreparedStatementLike[],
  ): void {
    const vector = documentVector(index, doc);
    if (!vector) return;
    statements.push(
      this.database
        .prepare(
          `INSERT OR REPLACE INTO ${VECTOR_ENTRIES_TABLE}
             (table_number, index_name, doc_id, vector_json)
           VALUES (?, ?, ?, ?)`,
        )
        .bind(table.number, index.name, doc._id, encodeVector(vector)),
    );
  }

  /** 读取持久化向量条目；null 表示索引尚未建立。 */
  async vectorEntries(
    table: TableInfo,
    index: VectorIndexInfo,
  ): Promise<Array<{ docId: string; vector: number[]; bytes: number }> | null> {
    const meta = await this.database
      .prepare(
        `SELECT table_number FROM ${VECTOR_META_TABLE}
         WHERE table_number = ? AND index_name = ?`,
      )
      .bind(table.number, index.name)
      .first<{ table_number: number }>();
    if (!meta) return null;
    const rows = await this.database
      .prepare(
        `SELECT doc_id, vector_json FROM ${VECTOR_ENTRIES_TABLE}
         WHERE table_number = ? AND index_name = ?`,
      )
      .bind(table.number, index.name)
      .all<{ doc_id: string; vector_json: string }>();
    const entries: Array<{ docId: string; vector: number[]; bytes: number }> = [];
    for (const row of rows.results ?? []) {
      const vector = decodeVector(row.vector_json, index.dimensions);
      if (!vector) continue;
      entries.push({ docId: row.doc_id, vector, bytes: vectorBytes(vector) });
    }
    return entries;
  }

  /** 启动时按 schema 补建 / 重建 D1 搜索倒排索引。 */
  private async ensureSearchIndexes(): Promise<void> {
    const statements: D1PreparedStatementLike[] = [];
    for (const table of this.schema.tables.values()) {
      for (const index of table.searchIndexes?.values() ?? []) {
        const filterFieldsJson = JSON.stringify(index.filterFields);
        const meta = await this.database
          .prepare(
            `SELECT search_field, filter_fields_json FROM ${SEARCH_META_TABLE}
             WHERE table_number = ? AND index_name = ?`,
          )
          .bind(table.number, index.name)
          .first<{ search_field: string; filter_fields_json: string }>();
        if (
          meta &&
          meta.search_field === index.searchField &&
          meta.filter_fields_json === filterFieldsJson
        ) {
          continue;
        }
        statements.push(
          this.database
            .prepare(
              `DELETE FROM ${SEARCH_DOCS_TABLE}
               WHERE table_number = ? AND index_name = ?`,
            )
            .bind(table.number, index.name),
          this.database
            .prepare(
              `DELETE FROM ${SEARCH_TOKENS_TABLE}
               WHERE table_number = ? AND index_name = ?`,
            )
            .bind(table.number, index.name),
          this.database
            .prepare(
              `DELETE FROM ${SEARCH_FILTERS_TABLE}
               WHERE table_number = ? AND index_name = ?`,
            )
            .bind(table.number, index.name),
          this.database
            .prepare(
              `INSERT INTO ${SEARCH_META_TABLE}
                 (table_number, index_name, search_field, filter_fields_json)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(table_number, index_name) DO UPDATE SET
                 search_field = excluded.search_field,
                 filter_fields_json = excluded.filter_fields_json`,
            )
            .bind(table.number, index.name, index.searchField, filterFieldsJson),
        );
        for (const doc of this.docMap.get(table.number)?.values() ?? []) {
          this.pushSearchInsertStatements(table, index, doc, statements);
        }
      }
    }
    if (statements.length === 0) return;
    if (this.database.batch) await this.database.batch(statements);
    else for (const statement of statements) await statement.run();
  }

  /** 生成删除一条文档搜索条目的语句。 */
  private pushSearchDeleteStatements(
    table: TableInfo,
    docId: string,
    statements: D1PreparedStatementLike[],
  ): void {
    for (const index of table.searchIndexes?.values() ?? []) {
      statements.push(
        this.database
          .prepare(
            `DELETE FROM ${SEARCH_DOCS_TABLE}
             WHERE table_number = ? AND index_name = ? AND doc_id = ?`,
          )
          .bind(table.number, index.name, docId),
        this.database
          .prepare(
            `DELETE FROM ${SEARCH_TOKENS_TABLE}
             WHERE table_number = ? AND index_name = ? AND doc_id = ?`,
          )
          .bind(table.number, index.name, docId),
        this.database
          .prepare(
            `DELETE FROM ${SEARCH_FILTERS_TABLE}
             WHERE table_number = ? AND index_name = ? AND doc_id = ?`,
          )
          .bind(table.number, index.name, docId),
      );
    }
  }

  /** 生成写入一条文档搜索条目的语句。 */
  private pushSearchInsertStatements(
    table: TableInfo,
    index: SearchIndexInfo,
    doc: Doc,
    statements: D1PreparedStatementLike[],
  ): void {
    const entry = searchEntryFor(index, doc);
    statements.push(
      this.database
        .prepare(
          `INSERT OR REPLACE INTO ${SEARCH_DOCS_TABLE}
             (table_number, index_name, doc_id, search_text)
           VALUES (?, ?, ?, ?)`,
        )
        .bind(table.number, index.name, doc._id, entry.text),
    );
    for (const token of entry.tokens) {
      statements.push(
        this.database
          .prepare(
            `INSERT OR REPLACE INTO ${SEARCH_TOKENS_TABLE}
               (table_number, index_name, doc_id, token)
             VALUES (?, ?, ?, ?)`,
          )
          .bind(table.number, index.name, doc._id, token),
      );
    }
    for (const filter of entry.filters) {
      statements.push(
        this.database
          .prepare(
            `INSERT OR REPLACE INTO ${SEARCH_FILTERS_TABLE}
               (table_number, index_name, doc_id, field, value_json)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .bind(table.number, index.name, doc._id, filter.field, filter.valueJson),
      );
    }
  }

  /**
   * 通过持久化倒排索引查候选文档 ID。
   *
   * 返回 null 表示索引尚未建立，调用方回退到扫描。
   */
  async searchDocIds(
    table: TableInfo,
    index: SearchIndexInfo,
    tokens: string[],
    filters: Array<{ field: string; valueJson: string }>,
  ): Promise<Set<string> | null> {
    const meta = await this.database
      .prepare(
        `SELECT table_number FROM ${SEARCH_META_TABLE}
         WHERE table_number = ? AND index_name = ?`,
      )
      .bind(table.number, index.name)
      .first<{ table_number: number }>();
    if (!meta) return null;

    let ids: Set<string> | null = null;
    const intersect = (next: Set<string>) => {
      if (ids === null) ids = next;
      else ids = new Set([...ids].filter((id) => next.has(id)));
    };

    if (tokens.length === 0) {
      const rows = await this.database
        .prepare(
          `SELECT doc_id FROM ${SEARCH_DOCS_TABLE}
           WHERE table_number = ? AND index_name = ?`,
        )
        .bind(table.number, index.name)
        .all<{ doc_id: string }>();
      intersect(new Set((rows.results ?? []).map((row) => row.doc_id)));
    } else {
      for (const token of tokens) {
        const rows = await this.database
          .prepare(
            `SELECT doc_id FROM ${SEARCH_TOKENS_TABLE}
             WHERE table_number = ? AND index_name = ? AND token >= ? AND token < ?`,
          )
          .bind(
            table.number,
            index.name,
            token,
            searchTokenPrefixUpperBound(token),
          )
          .all<{ doc_id: string }>();
        intersect(new Set((rows.results ?? []).map((row) => row.doc_id)));
      }
    }

    for (const filter of filters) {
      const rows = await this.database
        .prepare(
          `SELECT doc_id FROM ${SEARCH_FILTERS_TABLE}
           WHERE table_number = ? AND index_name = ? AND field = ? AND value_json = ?`,
        )
        .bind(table.number, index.name, filter.field, filter.valueJson)
        .all<{ doc_id: string }>();
      intersect(new Set((rows.results ?? []).map((row) => row.doc_id)));
    }
    return ids ?? new Set();
  }

  get isAsync(): boolean {
    return true;
  }

  /** 动态 createTable：更新 schema / mirror，并持久化表号。 */
  createTable(name: string): TableInfo {
    const tableName = name.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tableName)) {
      throw new Error(`Invalid table name "${name}"`);
    }
    const existing = this.schema.tables.get(tableName);
    if (existing) return existing;
    const number =
      Math.max(0, ...[...this.schema.tables.values()].map((table) => table.number)) + 1;
    const table: TableInfo = {
      name: tableName,
      number,
      indexes: dynamicIndexes(),
    };
    this.schema.tables.set(tableName, table);
    this.schema.order.push(tableName);
    this.docMap.set(number, new Map());
    this.pending = this.pending.then(async () => {
      await this.database
        .prepare(
          `INSERT OR IGNORE INTO ${TABLES_TABLE} (name, number, created_at)
           VALUES (?, ?, ?)`,
        )
        .bind(tableName, number, Date.now())
        .run();
    });
    return table;
  }

  get commitTs(): number {
    return this.commitTimestamp;
  }

  nextCommitTs(): number {
    this.commitTimestamp = Math.max(this.commitTimestamp + 1, Date.now());
    return this.commitTimestamp;
  }

  getTable(name: string): TableInfo {
    const table = this.schema.tables.get(name);
    if (!table) throw new Error(`Unknown table "${name}"`);
    return table;
  }

  getTableByNumber(number: number): TableInfo | undefined {
    return [...this.schema.tables.values()].find((table) => table.number === number);
  }

  findTable(name: string): TableInfo | undefined {
    return this.schema.tables.get(name);
  }

  get(table: TableInfo, id: string): Doc | null {
    return this.docMap.get(table.number)?.get(id) ?? null;
  }

  count(table: TableInfo): number {
    return this.docMap.get(table.number)?.size ?? 0;
  }

  scan(table: TableInfo): Doc[] {
    return [...(this.docMap.get(table.number)?.values() ?? [])];
  }

  /** 当前 shard / 数据库中所有表的文档总数。 */
  documentCount(): number {
    let total = 0;
    for (const map of this.docMap.values()) total += map.size;
    return total;
  }

  /** 全异步查询路径：直接读 D1，不经过内存 mirror。 */
  async getAsync(table: TableInfo, id: string): Promise<Doc | null> {
    const row = await this.database
      .prepare(
        `SELECT table_number, id, creation_time, data FROM ${DOCUMENTS_TABLE}
         WHERE table_number = ? AND id = ?`,
      )
      .bind(table.number, id)
      .first<D1DocumentRow>();
    return row ? this.rowToDoc(row) : null;
  }

  /** 全异步查询路径：直接扫描 D1。 */
  async scanAsync(table: TableInfo): Promise<Doc[]> {
    const rows = await this.database
      .prepare(
        `SELECT table_number, id, creation_time, data FROM ${DOCUMENTS_TABLE}
         WHERE table_number = ?`,
      )
      .bind(table.number)
      .all<D1DocumentRow>();
    return (rows.results ?? []).map((row) => this.rowToDoc(row));
  }

  async countAsync(table: TableInfo): Promise<number> {
    const row = await this.database
      .prepare(
        `SELECT COUNT(*) AS total FROM ${DOCUMENTS_TABLE} WHERE table_number = ?`,
      )
      .bind(table.number)
      .first<{ total: number }>();
    return Number(row?.total ?? 0);
  }

  /** 异步提交：复用内存 mirror 的写入逻辑，并等待 D1 落库。 */
  async commitAsync(writes: Iterable<PendingWrite>, timestamp: number): Promise<void> {
    this.commit(writes, timestamp);
    await this.flush();
  }

  async listHistoryAsync(options: {
    table?: string;
    op?: "insert" | "update" | "delete";
    docId?: string;
    minTime?: number;
    maxTime?: number;
    limit?: number;
    offset?: number;
  } = {}): Promise<{
    entries: HistoryEntry[];
    total: number;
    limit: number;
    offset: number;
  }> {
    const where: string[] = [];
    const params: unknown[] = [];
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
    const totalRow = await this.database
      .prepare(`SELECT COUNT(*) AS total FROM ${HISTORY_TABLE} ${whereSql}`)
      .bind(...params)
      .first<{ total: number }>();
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
    const offset = Math.max(0, options.offset ?? 0);
    const rows = await this.database
      .prepare(
        `SELECT * FROM ${HISTORY_TABLE} ${whereSql}
         ORDER BY commit_ts DESC, seq DESC LIMIT ? OFFSET ?`,
      )
      .bind(...params, limit, offset)
      .all<D1HistoryRow>();
    return {
      entries: (rows.results ?? []).map((row) => ({
        seq: Number(row.seq),
        commitTs: Number(row.commit_ts),
        tableNumber: Number(row.table_number),
        tableName: row.table_name,
        docId: row.doc_id,
        op: row.op,
        before: row.before_json ? JSON.parse(row.before_json) : null,
        after: row.after_json ? JSON.parse(row.after_json) : null,
      })),
      total: Number(totalRow?.total ?? 0),
      limit,
      offset,
    };
  }

  async countHistoryAsync(): Promise<number> {
    const row = await this.database
      .prepare(`SELECT COUNT(*) AS total FROM ${HISTORY_TABLE}`)
      .first<{ total: number }>();
    return Number(row?.total ?? 0);
  }

  private rowToDoc(row: D1DocumentRow): Doc {
    return {
      ...(jsonToConvex(JSON.parse(row.data)) as Record<string, unknown>),
      _id: row.id,
      _creationTime: Number(row.creation_time),
    } as Doc;
  }

  /** 内存引擎不做索引优化；返回全部文档 ID，后续约束/过滤仍会正确执行。 */
  findIndexDocIds(
    table: TableInfo,
    _index: IndexInfo,
    _field: string,
    _value: unknown,
  ): Set<string> {
    return new Set((this.docMap.get(table.number) ?? new Map()).keys());
  }

  allIndexDocIds(table: TableInfo, _index: IndexInfo): Set<string> {
    return new Set((this.docMap.get(table.number) ?? new Map()).keys());
  }

  listHistory(options: {
    table?: string;
    op?: "insert" | "update" | "delete";
    docId?: string;
    minTime?: number;
    maxTime?: number;
    limit?: number;
    offset?: number;
  } = {}): {
    entries: HistoryEntry[];
    total: number;
    limit: number;
    offset: number;
  } {
    let rows = [...this.history];
    if (options.table) rows = rows.filter((row) => row.tableName === options.table);
    if (options.op) rows = rows.filter((row) => row.op === options.op);
    if (options.docId) rows = rows.filter((row) => row.docId === options.docId);
    if (options.minTime !== undefined) {
      rows = rows.filter((row) => row.commitTs >= options.minTime!);
    }
    if (options.maxTime !== undefined) {
      rows = rows.filter((row) => row.commitTs <= options.maxTime!);
    }
    rows.sort((a, b) => b.commitTs - a.commitTs || b.seq - a.seq);
    const total = rows.length;
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
    const offset = Math.max(0, options.offset ?? 0);
    return {
      entries: rows.slice(offset, offset + limit).map((row) => ({
        seq: row.seq,
        commitTs: row.commitTs,
        tableNumber: row.tableNumber,
        tableName: row.tableName,
        docId: row.docId,
        op: row.op,
        before: row.before,
        after: row.after,
      })),
      total,
      limit,
      offset,
    };
  }

  countHistory(): number {
    return this.history.length;
  }

  /**
   * 同步更新内存并排队写入 D1。
   *
   * 写入失败时把受影响的文档恢复到提交前状态，并把错误抛给 `flush()`。
   */
  commit(writes: Iterable<PendingWrite>, timestamp: number): void {
    const writeList = [...writes];
    const previous = new Map<number, Map<string, { doc: Doc | null }>>();
    const statements: D1PreparedStatementLike[] = [];

    for (const write of writeList) {
      const table = this.getTableByNumber(write.tableNumber);
      if (!table) continue;
      const map = this.docMap.get(table.number)!;
      let tablePrevious = previous.get(table.number);
      if (!tablePrevious) {
        tablePrevious = new Map();
        previous.set(table.number, tablePrevious);
      }
      if (!tablePrevious.has(write.id)) {
        tablePrevious.set(write.id, { doc: map.get(write.id) ?? null });
      }

      if (write.kind === "delete") {
        map.delete(write.id);
        statements.push(
          this.database
            .prepare(
              `DELETE FROM ${DOCUMENTS_TABLE} WHERE table_number = ? AND id = ?`,
            )
            .bind(table.number, write.id),
        );
        this.pushSearchDeleteStatements(table, write.id, statements);
        this.pushVectorDeleteStatements(table, write.id, statements);
        this.pushHistory(timestamp, table, write.id, "delete", write.before, null);
        statements.push(
          this.database
            .prepare(
              `INSERT INTO ${HISTORY_TABLE}
               (commit_ts, table_number, table_name, doc_id, op, before_json, after_json)
               VALUES (?, ?, ?, ?, 'delete', ?, NULL)`,
            )
            .bind(
              timestamp,
              table.number,
              table.name,
              write.id,
              JSON.stringify(convexToJson(write.before)),
            ),
        );
        continue;
      }

      map.set(write.id, write.doc);
      this.pushSearchDeleteStatements(table, write.id, statements);
      this.pushVectorDeleteStatements(table, write.id, statements);
      for (const index of table.searchIndexes?.values() ?? []) {
        this.pushSearchInsertStatements(table, index, write.doc, statements);
      }
      for (const index of table.vectorIndexes?.values() ?? []) {
        this.pushVectorInsertStatement(table, index, write.doc, statements);
      }
      statements.push(
        this.database
          .prepare(
            `INSERT INTO ${DOCUMENTS_TABLE} (table_number, id, creation_time, data)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(table_number, id) DO UPDATE SET
               creation_time = excluded.creation_time,
               data = excluded.data`,
          )
          .bind(
            table.number,
            write.id,
            write.doc._creationTime,
            JSON.stringify(convexToJson(write.doc)),
          ),
      );
      this.pushHistory(
        timestamp,
        table,
        write.id,
        write.before ? "update" : "insert",
        write.before ?? null,
        write.doc,
      );
      statements.push(
        this.database
          .prepare(
            `INSERT INTO ${HISTORY_TABLE}
             (commit_ts, table_number, table_name, doc_id, op, before_json, after_json)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            timestamp,
            table.number,
            table.name,
            write.id,
            write.before ? "update" : "insert",
            write.before ? JSON.stringify(convexToJson(write.before)) : null,
            JSON.stringify(convexToJson(write.doc)),
          ),
      );
    }

    if (writeList.length === 0) {
      this.commitTimestamp = timestamp;
      return;
    }
    statements.push(
      this.database
        .prepare(
          `INSERT INTO ${META_TABLE} (key, value) VALUES ('commit_ts', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .bind(String(timestamp)),
    );

    this.commitTimestamp = timestamp;
    this.pending = this.pending.then(async () => {
      try {
        if (this.database.batch) {
          await this.database.batch(statements);
        } else {
          for (const statement of statements) await statement.run();
        }
      } catch (error) {
        // 回滚内存 Map，避免后续查询读到未落库的数据。
        for (const [tableNumber, docs] of previous) {
          const map = this.docMap.get(tableNumber)!;
          for (const [id, entry] of docs) {
            if (entry.doc) map.set(id, entry.doc);
            else map.delete(id);
          }
        }
        throw error;
      }
    });
  }

  /** 等待所有排队中的 D1 写入完成；Runtime 在 mutation 返回前调用。 */
  async flush(): Promise<void> {
    try {
      await this.pending;
    } finally {
      // 写入失败也必须重置队列，否则后续 mutation 会永久卡在 rejected promise。
      this.pending = Promise.resolve();
    }
  }

  private pushHistory(
    timestamp: number,
    table: TableInfo,
    docId: string,
    op: "insert" | "update" | "delete",
    before: Doc | null,
    after: Doc | null,
  ): void {
    this.history.push({
      seq: this.nextHistorySeq++,
      commitTs: timestamp,
      tableNumber: table.number,
      tableName: table.name,
      docId,
      op,
      before: before ? snapshotDoc(before) : null,
      after: after ? snapshotDoc(after) : null,
    });
    if (this.history.length > 20_000) {
      this.history.splice(0, this.history.length - 20_000);
    }
  }
}

interface HistoryRowInternal {
  seq: number;
  commitTs: number;
  tableNumber: number;
  tableName: string;
  docId: string;
  op: "insert" | "update" | "delete";
  before: unknown;
  after: unknown;
}

function snapshotDoc(doc: Doc): unknown {
  return JSON.parse(JSON.stringify(convexToJson(doc)));
}
