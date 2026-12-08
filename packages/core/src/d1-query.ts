/**
 * ============================================================================
 * Fully async D1 query path
 * ============================================================================
 *
 * `AsyncCachedDocumentStore` provides both a sync mirror (for the dashboard) and async
 * methods. This is where D1 mode actually runs user query / mutation transactions and the
 * QueryBuilder:
 *
 * - All reads hit D1 directly via `await store.scanAsync/getAsync`, no longer relying on
 *   the mirror;
 * - Mutations validate against the schema in an in-memory overlay, then `await
 *   commitAsync` on commit;
 * - The QueryBuilder's `collect/take/first/unique/paginate` all go through async;
 * - Indexes are only for semantic validation; execution uses D1 scans, prioritizing
 *   correctness.
 */

import {
  compareConstraint,
  evaluateExpression,
  fieldValue,
  IndexRangeBuilder,
  FilterBuilder,
  type Constraint,
  type Doc,
  type Expression,
  type PaginationOptions,
  type PaginationResult,
  type PendingWrite,
  type TransactionSharedState,
} from "./database.ts";
import { getIndex, getSearchIndex, type IndexInfo, type TableInfo } from "./schema.ts";
import {
  compareSearchResults,
  matchSearchDocument,
  searchFiltersFor,
  searchTokensForTerm,
  SearchIndexBuilder,
  type SearchQuery,
} from "./search.ts";
import { decodeDocumentId, newDocumentId } from "./id-codec.ts";
import {
  compareValuesSafe,
  convexToJson,
  jsonToConvex,
  validateDocument,
} from "./values.ts";
/** Minimal store interface for D1 async transactions; ScopedDocumentStore also fits. */
export interface D1AsyncStoreLike {
  readonly isAsync: true;
  getTable(name: string): TableInfo;
  findTable(name: string): TableInfo | undefined;
  getTableByNumber(number: number): TableInfo | undefined;
  getAsync(table: TableInfo, id: string): Promise<Doc | null>;
  scanAsync(table: TableInfo): Promise<Doc[]>;
  commitAsync(writes: Iterable<PendingWrite>, timestamp: number): Promise<void>;
  /** Looks up candidates via the D1-persisted inverted index; falls back to a scan. */
  searchDocIds?(
    table: TableInfo,
    index: import("./schema.ts").SearchIndexInfo,
    tokens: string[],
    filters: Array<{ field: string; valueJson: string }>,
  ): Promise<Set<string> | null>;
  /** Persistent vector index; vectorSearch falls back to scanning when unimplemented. */
  vectorEntries?(
    table: TableInfo,
    index: import("./schema.ts").VectorIndexInfo,
  ): Promise<Array<{ docId: string; vector: number[]; bytes: number }> | null>;
}

/** D1 async transaction: same overlay as the sync Transaction, but reads and commits are
 * async. */
export class D1AsyncTransaction {
  readonly isAsync = true;
  private readonly overlay: TransactionSharedState["overlay"];
  private readonly writes: TransactionSharedState["writes"];
  readonly shared: TransactionSharedState;
  private readDocuments = 0;
  private readBytes = 0;
  private writeDocuments = 0;
  private writeBytes = 0;
  private textIndexQueryBytes = 0;
  private vectorIndexReadQueryBytes = 0;

  constructor(
    readonly store: D1AsyncStoreLike,
    readonly commitTs: number,
    readonly readOnly = false,
    shared?: TransactionSharedState,
  ) {
    this.shared = shared ?? { overlay: new Map(), writes: new Map() };
    this.overlay = this.shared.overlay;
    this.writes = this.shared.writes;
  }

  private get validationContext() {
    return {
      tableNumber: (tableName: string) => this.store.findTable(tableName)?.number,
    };
  }

  private key(tableNumber: number, id: string): string {
    return `${tableNumber}:${id}`;
  }

  private countRead(doc: Doc | null): void {
    if (!doc) return;
    this.readDocuments += 1;
    try {
      this.readBytes += JSON.stringify(doc).length;
    } catch {
      // Ignore non-serializable stats failures.
    }
  }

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

  /** Merges a forked child transaction's usage into its parent, so the execution log does
   * not undercount component reads and writes. */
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

  /** Records how many bytes of search fields a search query read (searchQueryGb). */
  countTextIndexQuery(bytes: number): void {
    this.textIndexQueryBytes += bytes;
  }

  /** Records the vector bytes actually read by a vector query. */
  countVectorIndexQuery(bytes: number): void {
    this.vectorIndexReadQueryBytes += bytes;
  }

  hasPendingWrites(tableName?: string): boolean {
    if (!tableName) return this.overlay.size > 0;
    const table = this.store.getTable(tableName);
    for (const write of this.writes.values()) {
      if (write.tableNumber === table.number) return true;
    }
    return false;
  }

  /** Write set of this transaction; after commit the Runtime syncs external Vectorize. */
  pendingWrites(): PendingWrite[] {
    return [...this.writes.values()];
  }

  async get(tableName: string, id: string): Promise<Doc | null> {
    const table = this.store.getTable(tableName);
    const pending = this.overlay.get(this.key(table.number, id));
    if (pending) {
      this.countRead(pending.doc);
      return pending.doc;
    }
    const doc = await this.store.getAsync(table, id);
    this.countRead(doc);
    return doc;
  }

  async getById(id: string): Promise<Doc | null> {
    const decoded = decodeDocumentId(id);
    const table = this.store.getTableByNumber(decoded.tableNumber);
    if (!table) {
      throw new Error(
        `Document ID belongs to an unknown table (number ${decoded.tableNumber})`,
      );
    }
    return this.get(table.name, id);
  }

  async scan(tableName: string): Promise<Doc[]> {
    const table = this.store.getTable(tableName);
    const merged = new Map<string, Doc>();
    for (const doc of await this.store.scanAsync(table)) merged.set(doc._id, doc);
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
    const doc: Doc = { ...document, _id: id, _creationTime: this.commitTs };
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

  async patch(
    tableName: string,
    id: string,
    patch: Record<string, unknown>,
  ): Promise<void> {
    this.assertWritable();
    const table = this.store.getTable(tableName);
    const current = await this.get(tableName, id);
    if (!current) throw new Error(`Document ${id} not found in table "${tableName}"`);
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
    const before = previous ? previous.before : current;
    this.writes.set(key, {
      kind: "put",
      tableNumber: table.number,
      id,
      doc: next,
      ...(before ? { before } : {}),
    });
  }

  async replace(
    tableName: string,
    id: string,
    document: Record<string, unknown>,
  ): Promise<void> {
    this.assertWritable();
    const table = this.store.getTable(tableName);
    const current = await this.get(tableName, id);
    if (!current) throw new Error(`Document ${id} not found in table "${tableName}"`);
    const next: Doc = {
      ...document,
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

  async restore(tableName: string, document: Record<string, unknown>): Promise<void> {
    this.assertWritable();
    const table = this.store.getTable(tableName);
    const id = typeof document._id === "string" ? document._id : "";
    const creationTime = document._creationTime;
    if (!id || typeof creationTime !== "number") {
      throw new Error(
        `Snapshot document in "${tableName}" is missing _id or _creationTime`,
      );
    }
    validateDocument(table.validator, document, table.name, this.validationContext);
    const key = `${table.number}:${id}`;
    const previous = this.writes.get(key);
    const before = previous
      ? previous.before
      : ((await this.get(tableName, id)) ?? undefined);
    this.setOverlay(table, id, document as Doc);
    this.writes.set(key, {
      kind: "put",
      tableNumber: table.number,
      id,
      doc: document as Doc,
      ...(before ? { before } : {}),
    });
  }

  async delete(tableName: string, id: string): Promise<void> {
    this.assertWritable();
    const table = this.store.getTable(tableName);
    const current = await this.get(tableName, id);
    if (!current) throw new Error(`Document ${id} not found in table "${tableName}"`);
    const key = `${table.number}:${id}`;
    const previous = this.writes.get(key);
    if (previous?.kind === "put" && !previous.before) {
      this.writes.delete(key);
      this.overlay.delete(this.key(table.number, id));
      // The net effect isn't persisted, but the delete call itself still counts as a
      // document write.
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

  async commit(): Promise<void> {
    this.assertWritable();
    await this.store.commitAsync(this.writes.values(), this.commitTs);
  }

  private setOverlay(table: TableInfo, id: string, doc: Doc | null): void {
    this.writeDocuments += 1;
    try {
      this.writeBytes += doc ? JSON.stringify(doc).length : 0;
    } catch {
      // ignore
    }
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

/** D1 async QueryBuilder; its API is exactly the same as the synchronous QueryBuilder. */
export class D1AsyncQueryBuilder {
  private index?: IndexInfo;
  private search?: SearchQuery;
  private constraints: Constraint[] = [];
  private filterExpression?: Expression;
  private orderDirection: "asc" | "desc" = "asc";

  constructor(
    private readonly tx: D1AsyncTransaction,
    private readonly tableName: string,
  ) {}

  private clone(): D1AsyncQueryBuilder {
    const next = new D1AsyncQueryBuilder(this.tx, this.tableName);
    next.index = this.index;
    next.search = this.search;
    next.constraints = [...this.constraints];
    next.filterExpression = this.filterExpression;
    next.orderDirection = this.orderDirection;
    return next;
  }

  /**
   * Select a full-text search index; field validation and sync QueryBuilder share the same
   * SearchIndexBuilder, guaranteeing consistent D1 / SQLite semantics.
   */
  withSearchIndex(
    indexName: string,
    range: (builder: SearchIndexBuilder) => SearchIndexBuilder | void,
  ): D1AsyncQueryBuilder {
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

  withIndex(
    indexName: string,
    range?: (builder: IndexRangeBuilder) => IndexRangeBuilder | void,
  ): D1AsyncQueryBuilder {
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

  order(direction: "asc" | "desc"): D1AsyncQueryBuilder {
    const next = this.clone();
    next.orderDirection = direction;
    return next;
  }

  filter(
    predicate: (builder: FilterBuilder) => Expression | boolean,
  ): D1AsyncQueryBuilder {
    const next = this.clone();
    const result = predicate(new FilterBuilder());
    next.filterExpression =
      typeof result === "boolean" ? { kind: "value", value: result } : result;
    return next;
  }

  async collect(): Promise<Doc[]> {
    return this.execute();
  }

  async take(n: number): Promise<Doc[]> {
    if (!Number.isInteger(n) || n < 0) {
      throw new Error(`take(n) expects a non-negative integer, got ${n}`);
    }
    return (await this.execute()).slice(0, n);
  }

  async first(): Promise<Doc | null> {
    return (await this.execute())[0] ?? null;
  }

  /**
   * Return the single result.
   *
   * Matches the Convex / SQLite path: 0 rows returns null (not throw), only multiple rows
   * indicate broken index / unique constraint. Official components like Convex Auth use
   * `.unique()` heavily for "create if not found" checks; throwing here would make
   * registration fail outright.
   */
  async unique(): Promise<Doc | null> {
    const results = await this.execute();
    if (results.length > 1) {
      throw new Error(
        `unique() found multiple documents (${results.length}) in table "${this.tableName}"`,
      );
    }
    return results[0] ?? null;
  }

  async paginate(options: PaginationOptions): Promise<PaginationResult<Doc>> {
    if (!Number.isInteger(options.numItems) || options.numItems <= 0) {
      throw new Error(
        `paginate({ numItems }) must be a positive integer, got ${options.numItems}`,
      );
    }
    const all = await this.execute();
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

  async *[Symbol.asyncIterator](): AsyncIterator<Doc> {
    for (const doc of await this.execute()) yield doc;
  }

  private async execute(): Promise<Doc[]> {
    if (this.search) {
      const table = this.tx.store.getTable(this.tableName);
      let candidates: Doc[] | null = null;
      if (!this.tx.hasPendingWrites(this.tableName) && this.tx.store.searchDocIds) {
        const ids = await this.tx.store.searchDocIds(
          table,
          this.search.index,
          searchTokensForTerm(this.search.term),
          searchFiltersFor(this.search),
        );
        if (ids) {
          candidates = [];
          for (const id of ids) {
            const doc = await this.tx.get(this.tableName, id);
            if (doc) candidates.push(doc);
          }
        }
      }
      if (!candidates) candidates = await this.tx.scan(this.tableName);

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

    let candidates = await this.tx.scan(this.tableName);
    candidates = candidates.filter((doc) =>
      this.constraints.every((constraint) =>
        compareConstraint(
          fieldValue(doc, constraint.field),
          constraint.op,
          constraint.value,
        ),
      ),
    );
    if (this.filterExpression) {
      candidates = candidates.filter((doc) =>
        Boolean(evaluateExpression(this.filterExpression!, doc)),
      );
    }
    candidates.sort((a, b) => this.compareDocs(a, b));
    if (this.orderDirection === "desc") candidates.reverse();
    return candidates;
  }

  private compareDocs(a: Doc, b: Doc): number {
    const fields = this.index?.fields ?? ["_creationTime", "_id"];
    for (const field of fields) {
      const compared = compareValuesSafe(fieldValue(a, field), fieldValue(b, field));
      if (compared !== 0) return compared;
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
    return btoa(JSON.stringify(payload));
  }

  private findCursorPosition(all: Doc[], cursor: string): number {
    let payload: {
      index: string | null;
      fields: unknown[];
      creationTime?: number;
      id: string;
    };
    try {
      payload = JSON.parse(atob(cursor));
    } catch {
      throw new Error("Invalid pagination cursor");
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
    const found = all.findIndex(
      (doc) =>
        doc._id === cursorDoc._id &&
        compareValuesSafe(fieldValue(doc, "_creationTime"), cursorDoc._creationTime) ===
          0,
    );
    return found < 0 ? 0 : found + 1;
  }
}
