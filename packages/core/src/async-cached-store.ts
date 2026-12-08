/**
 * ============================================================================
 * D1 document store implementation (`@vultro/docstore-d1`)
 * ============================================================================
 *
 * Moved out of core's `d1.ts`: the caching, async write queue, and query translation for
 * the D1 document store belong to the Cloudflare D1 backend, and this package provides
 * the full implementation; core keeps only `D1DeploymentStore` and the minimal structural
 * types.
 */

import type { Doc, HistoryEntry, PendingWrite } from "./document-store.ts";
import type { D1DatabaseLike, D1PreparedStatementLike } from "./d1.ts";
import {
  getTable,
  type IndexInfo,
  type SchemaInfo,
  type SearchIndexInfo,
  type TableInfo,
  type VectorIndexInfo,
} from "./schema.ts";
import { searchEntryFor, searchTokenPrefixUpperBound } from "./search.ts";
import { decodeVector, documentVector, encodeVector, vectorBytes } from "./vector.ts";
import { convexToJson, jsonToConvex } from "./values.ts";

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
    [
      "by_creation_time",
      { name: "by_creation_time", fields: ["_creationTime"], virtual: true },
    ],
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
 * A synchronous-interface `DocumentStore` implementation backed by D1.
 *
 * Method signatures align with `DocumentStore`, so Runtime / QueryBuilder / components
 * need no call-site changes; only `load()` / `flush()` are extra async lifecycle methods.
 */
export class AsyncCachedDocumentStore {
  private readonly docMap = new Map<number, Map<string, Doc>>();
  private readonly history: HistoryRowInternal[] = [];
  private commitTimestamp = Date.now();
  private pending: Promise<void> = Promise.resolve();
  private nextHistorySeq = 1;

  constructor(
    private readonly schema: SchemaInfo,
    private readonly database: D1DatabaseLike,
  ) {
    // The D1 store does not go through `DocumentStore.initialize()`, so table numbers are
    // assigned here in schema order. Table numbers are stable and encoded into document
    // IDs, so they must match the declaration order in the schema.
    schema.order.forEach((name, index) => {
      const table = schema.tables.get(name);
      if (!table) return;
      table.number = index + 1;
      this.docMap.set(table.number, new Map());
    });
  }

  /** DocumentStore-compatible: the table structure is created in load(). */
  initialize(): void {}

  /** Loads all documents and history from D1; called on DO cold start. */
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
    // Persistent search inverted index on the same path as SQLite.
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
      .prepare(`SELECT table_number, id, creation_time, data FROM ${DOCUMENTS_TABLE}`)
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

  /** Backfill / rebuild the local D1 vector index from the schema at startup. */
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

  /** Builds a statement that deletes one document vector entry. */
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

  /** Builds the statement that inserts a document vector entry. */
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

  /** Reads a persisted vector entry; `null` means the index has not been built yet. */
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

  /** Build/rebuild the D1 search inverted index from the schema at startup. */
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

  /** Generates the statement that deletes a document search entry. */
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

  /** Generates the statement that writes a document search entry. */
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
   * Look up candidate document IDs via the persisted inverted index.
   *
   * Returns null if the index hasn't been built; callers fall back to a scan.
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
          .bind(table.number, index.name, token, searchTokenPrefixUpperBound(token))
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

  /** Dynamic createTable: updates schema / mirror and persists the table number. */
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

  /** Total number of documents across all tables in the current shard/database. */
  documentCount(): number {
    let total = 0;
    for (const map of this.docMap.values()) total += map.size;
    return total;
  }

  /** Fully async query path: reads D1 directly, bypassing the in-memory mirror. */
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

  /** Fully async query path: scans D1 directly. */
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
      .prepare(`SELECT COUNT(*) AS total FROM ${DOCUMENTS_TABLE} WHERE table_number = ?`)
      .bind(table.number)
      .first<{ total: number }>();
    return Number(row?.total ?? 0);
  }

  /** Submits asynchronously: reuse the mirror's write path, then wait for D1 persistence. */
  async commitAsync(writes: Iterable<PendingWrite>, timestamp: number): Promise<void> {
    this.commit(writes, timestamp);
    await this.flush();
  }

  async listHistoryAsync(
    options: {
      table?: string;
      op?: "insert" | "update" | "delete";
      docId?: string;
      minTime?: number;
      maxTime?: number;
      limit?: number;
      offset?: number;
    } = {},
  ): Promise<{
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

  /** The in-memory engine skips index optimization and returns all ids; constraints and
   * filters still apply correctly afterwards. */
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

  listHistory(
    options: {
      table?: string;
      op?: "insert" | "update" | "delete";
      docId?: string;
      minTime?: number;
      maxTime?: number;
      limit?: number;
      offset?: number;
    } = {},
  ): {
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
   * Synchronously update memory and queue the writes to D1.
   *
   * If a write fails, revert the affected documents to their pre-commit state and throw
   * the error to `flush()`.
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
            .prepare(`DELETE FROM ${DOCUMENTS_TABLE} WHERE table_number = ? AND id = ?`)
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
        // Roll back the in-memory Map so later queries don't read data that hasn't been
        // persisted.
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

  /** Waits for all queued D1 writes; the Runtime calls it before a mutation returns. */
  async flush(): Promise<void> {
    try {
      await this.pending;
    } finally {
      // The queue must be reset even if the write fails; otherwise later mutations stay
      // stuck on a rejected promise forever.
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
