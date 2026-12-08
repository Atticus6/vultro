/**
 * ============================================================================
 * SQLite document store (`@vultro/docstore-sqlite`)
 * ============================================================================
 *
 * This is the default document store engine of `@vultro/core`; the code lives
 * in the SQLite backend package because core only defines the `DocumentStore`
 * interface plus the query / transaction builders, and re-exports this class
 * from `@vultro/core/database` for compatibility.
 *
 * It depends on core's schema parsing, value encoding, search / vector indexes
 * and the minimal SQL interface; all of those are platform-agnostic shared
 * modules with no runtime adapter code.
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

/** Document shape at runtime: a Convex document = user fields + `_id` + `_creationTime`. */
export interface Doc {
  _id: string;
  _creationTime: number;
  [key: string]: unknown;
}

/** One document write waiting to be committed. Patches are already merged into a full put inside the transaction. */
export type PendingWrite =
  | { kind: "put"; tableNumber: number; id: string; doc: Doc; before?: Doc }
  | { kind: "delete"; tableNumber: number; id: string; before: Doc };

/** Columns that store a document in SQLite. `data` is the Convex-JSON encoded string. */
interface DocumentRow {
  id: string;
  creation_time: number;
  data: string;
}

/** One document change history entry. */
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

/** Columns that store an index entry in SQLite. */
interface IndexEntryRow {
  doc_id: string;
}

const META_COMMIT_TS = "commit_ts";

/** Default virtual indexes for dynamic tables; kept in sync with the readSchema rules. */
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
   * Initialize the database: create tables, allocate stable table numbers and
   * backfill indexes.
   *
   * Must be idempotent: a Durable Object can restart at any time, so
   * `initialize()` runs on every construction but must never damage existing
   * data.
   */
  initialize(): void {
    if (this.initialized) return;

    // ---------- Base schema ----------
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
    // Full-text search inverted index: `docs` holds the raw search text,
    // `tokens` holds token prefixes and `filters` holds equality conditions for
    // filterFields. This derived data is backfilled / rebuilt from the schema on
    // startup.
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
    // Local vector index: stores normalized vector JSON and computes cosine similarity at query time.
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
    // Document change history: used by the dashboard History page and for
    // debugging. Only the latest 20000 rows are kept so the log cannot grow
    // without bound.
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

    // ---------- Commit timestamp ----------
    // Convex uses the commit timestamp both as `_creationTime` and as the
    // version in the sync protocol. Persist it so versions stay monotonically
    // increasing across DO restarts.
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

    // ---------- Table number allocation ----------
    // Table numbers are encoded into document IDs, so they must be stable and
    // unique. New tables are numbered in schema declaration order; existing
    // tables keep their original number.
    const existingRows = this.sql.exec<{ name: string; number: number }>(
      `SELECT name, number FROM _vultro_tables`,
    );
    const existing = new Map(existingRows.map((row) => [row.name, row.number]));
    // Tables created dynamically via createTable are not declared in
    // schema.ts; restore them from persisted metadata so their data stays
    // queryable after a restart.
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

    // ---------- Index backfill ----------
    // Index entries are purely derived data. When an index definition changes
    // (different field list), drop every entry of that index and rebuild it so
    // we never end up with a half-stale index.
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
   * Create a dynamic table at runtime (the official dashboard's Create Table).
   *
   * The table definition only contains virtual indexes and documents bypass the
   * schema validator; it is persisted in `_vultro_tables` and restored
   * automatically by `initialize()` after a restart.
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

  /** Latest committed timestamp. */
  get commitTs(): number {
    return this.commitTimestamp;
  }

  /**
   * Reserve the commit timestamp for the next mutation.
   *
   * Uses `max(previous + 1, now)` instead of plain `Date.now()`:
   * - commits within the same millisecond still get strictly increasing
   *   versions;
   * - the sync protocol requires monotonic versions, otherwise clients would
   *   see data "moving backwards".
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

  /** Find a table by name; returns undefined when missing (validators use it for soft checks). */
  findTable(name: string): TableInfo | undefined {
    return this.schema.tables.get(name);
  }

  /** Read one committed document; returns null when it does not exist. */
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

  /** Count documents in a table (used by the dashboard / analytics). */
  count(table: TableInfo): number {
    const rows = this.sql.exec<{ count: number }>(
      `SELECT COUNT(*) AS count FROM _vultro_documents WHERE table_number = ?`,
      table.number,
    );
    return Number(rows[0]?.count ?? 0);
  }

  /**
   * Document change history (the dashboard History page).
   *
   * `before` / `after` use the same Convex JSON encoding as the dashboard table
   * data, so the frontend can render them directly.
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

  /** Scan a whole table (ordered by creation time). */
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
   * Use an index to find the document IDs whose field equals a value.
   *
   * Only equality candidate sets are produced here; range conditions and
   * ordering are handled by the query executor with Convex value comparison
   * rules, so null / number / string / bytes sort exactly like Convex.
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

  /** Collect every document ID under an index (for queries with only range conditions). */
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
   * Commit a batch of writes atomically.
   *
   * Prefers the `transactionSync` provided by Durable Objects; test adapters
   * fall back to plain SQL `BEGIN IMMEDIATE / COMMIT / ROLLBACK`.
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

        // Rebuild this document's entries in every index. Deleting first keeps
        // stale values out of the index after a field is removed.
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

      // History rows are written in the same transaction as the data and the
      // version, so a rolled-back mutation leaves no history behind.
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

      // Bound the history table size: keep only the latest 20000 rows.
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

      // The version bump must share the transaction with the data writes;
      // otherwise a crash could leave data written while the version lags.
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

  /** Delete a document's entries from every search index. */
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

  /** Write a document's search text, tokens and filter entries. */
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
   * Ensure a search index matches the schema declaration.
   *
   * When the search field or filterFields change, clear and rebuild it;
   * otherwise keep the existing inverted tables.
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
   * Look up candidate document IDs through the inverted index.
   *
   * Returning null means the index metadata is missing (for example right after
   * a schema upgrade, before the backfill), and callers must fall back to a
   * document scan to stay correct.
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

  /** Delete a document's entries from every vector index. */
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

  /** Write a document's vector entry; skipped when the field is missing or the dimensions mismatch. */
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

  /** Ensure a vector index matches the schema; rebuild when the dimensions or fields change. */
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
   * Read persisted vector entries; null means the index is not built yet and
   * callers must fall back to a scan.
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

  /** Rebuild index entries when the index is missing or its fields changed. */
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

/** Read an index field; system fields are taken straight from the document. */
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
