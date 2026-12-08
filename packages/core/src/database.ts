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
 * Document store / transactions / query executor
 * ============================================================================
 *
 * This layer is the "database kernel" of the whole runtime, and its
 * responsibilities match the document store of the Convex server:
 *
 * 1. Documents are stored in SQLite keyed by "table number + document ID";
 * 2. Every document carries the Convex system fields `_id` and `_creationTime`;
 * 3. Indexes are materialized as "index name + document ID + field + encoded
 *    value" so equality lookups are cheap;
 * 4. All writes produced by one mutation first go into an in-memory overlay and
 *    are persisted atomically on commit;
 * 5. A transaction can read its own uncommitted writes (read-your-writes),
 *    matching Convex semantics.
 *
 * Why "in-memory overlay + persist on commit":
 * - User functions are asynchronous, so holding one long transaction would keep
 *   SQLite locked;
 * - The overlay lets `ctx.db.insert/query/get` observe consistent results within
 *   a single mutation;
 * - The commit phase performs synchronous SQL only, so Durable Object's
 *   `storage.transactionSync` can be used safely and the document + index writes
 *   either all succeed or all roll back.
 */

/**
 * The document store is implemented by each docstore package; core keeps only
 * the query / transaction builders, the `DocumentStore` interface and field
 * reading helpers.
 */
import type { DocumentStore, Doc, HistoryEntry, PendingWrite } from "./document-store.ts";
export type { DocumentStore, Doc, HistoryEntry, PendingWrite };

/** Reads an index field; system fields are taken straight from the document. */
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
 * A write transaction.
 *
 * - All writes first enter `overlay`, and reads hit the overlay first;
 * - `commit()` turns everything into SQL writes and persists it in one go;
 * - On failure the object can simply be discarded; no explicit rollback.
 */
/**
 * Shareable transaction state.
 *
 * Cross-component calls must share the overlay / writes of the outer mutation
 * so "component writes commit or roll back with the top-level transaction".
 * Forked child transactions only swap `store` for the component's scoped store
 * while overlay / writes keep pointing at the same data.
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
  /** Read / write counters for the transaction, shown by the official dashboard's usageStats. */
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

  /** Resolves a table name to its number, used by `v.id(...)` validation. */
  private get validationContext() {
    return {
      tableNumber: (tableName: string) => this.store.findTable(tableName)?.number,
    };
  }

  private key(tableNumber: number, id: string): string {
    return `${tableNumber}:${id}`;
  }

  /** Approximate serialized size of one document; returns 0 instead of throwing, stats must not break the main flow. */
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

  /** Usage stats of the current transaction; the Runtime writes them into the ExecutionLog. */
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

  /** Merges the usage of a forked child transaction so execution logs include component reads and writes. */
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

  /** Records the search field bytes read by one search query (for searchQueryGb metering). */
  countTextIndexQuery(bytes: number): void {
    this.textIndexQueryBytes += bytes;
  }

  /** Records the vector bytes read by one vector query. */
  countVectorIndexQuery(bytes: number): void {
    this.vectorIndexReadQueryBytes += bytes;
  }

  /** Reads a document (including uncommitted writes). */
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

  /** Looks up the table by ID and reads the document. Backs the newer `ctx.db.get(id)` API. */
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
   * Scans the whole table and merges the overlay:
   * - an overwritten committed document uses the overlay version;
   * - documents added in the overlay are appended;
   * - documents deleted in the overlay are removed.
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
    // Patch after insert in the same transaction: keep the original before
    // (undefined), otherwise the history records it as an update of a committed
    // document that never existed.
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
    // Aligned with Convex: `replace` may receive a document returned directly by
    // `ctx.db.get()` (with `_id` / `_creationTime`). System fields are owned by
    // the storage layer, so ignore the caller's values here; otherwise official
    // components (workflow / workpool for example) cannot replace documents.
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
   * Restores a snapshot document, keeping the original `_id` / `_creationTime`.
   *
   * Only used by deployment snapshot restore; ordinary user writes still go
   * through insert and let the database generate the ID. Full schema validation
   * is performed.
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
    // Delete after insert in the same transaction: the net effect is that the
    // document never existed.
    if (previous?.kind === "put" && !previous.before) {
      this.writes.delete(key);
      this.overlay.delete(this.key(table.number, id));
      // Nothing is persisted, but the delete call still counts as one document write.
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
   * Whether the current transaction has uncommitted writes.
   *
   * When a table name is given only that table is checked, so "writing an app
   * table" does not make "reading a component table" drop the index and fall
   * back to a full scan.
   */
  hasPendingWrites(tableName?: string): boolean {
    if (!tableName) return this.overlay.size > 0;
    const table = this.store.getTable(tableName);
    for (const write of this.writes.values()) {
      if (write.tableNumber === table.number) return true;
    }
    return false;
  }

  /** The write set of this transaction; after commit the Runtime uses it to sync external Vectorize. */
  pendingWrites(): PendingWrite[] {
    return [...this.writes.values()];
  }

  /** Persists the overlay and the write set to SQLite. */
  commit(): void {
    this.assertWritable();
    if (this.writes.size === 0) {
      // Advance the version even without writes so the sync protocol does not
      // stall on an "empty commit".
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
 * Query builder
 * ============================================================================
 *
 * Matches Convex's chainable query API:
 *
 * ```ts
 * await ctx.db
 *   .query("messages")
 *   .withIndex("by_channel", (q) => q.eq("channel", "general"))
 *   .order("desc")
 *   .take(20);
 * ```
 *
 * Execution strategy:
 * 1. With an index, narrow by equality using the index first;
 * 2. After merging the transaction overlay, finish range conditions and sorting
 *    in JS with `compareValues`;
 * 3. This preserves Convex value ordering semantics (null < boolean < number <
 *    string ...) exactly like the official implementation, without generating
 *    complex SQL per index combination.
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

/** Index range builder, the `q` in `withIndex(name, (q) => q.eq(...))`. */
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

/** Filter expression builder, the `q` in `.filter((q) => q.eq(q.field("x"), 1))`. */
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

/** Pagination options, aligned with Convex's `PaginationOptions`. */
export interface PaginationOptions {
  numItems: number;
  cursor: string | null;
}

export interface PaginationResult<T> {
  page: T[];
  isDone: boolean;
  continueCursor: string;
}

/** Ways to consume query results. */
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
   * Selects a full-text search index.
   *
   * Mutually exclusive with `withIndex`; calling it clears the ordinary index
   * range conditions. Search conditions are validated by `SearchIndexBuilder`,
   * so undeclared fields are rejected.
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
   * Selects an index and optionally builds range conditions.
   *
   * As in Convex, calling `withIndex` again replaces the previous selection.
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

  /** Sets the sort direction. */
  order(direction: "asc" | "desc"): QueryBuilder {
    const next = this.clone();
    next.orderDirection = direction;
    return next;
  }

  /** Adds a post-filter condition. */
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

  /** Returns all results. */
  async collect(): Promise<Doc[]> {
    return this.execute();
  }

  /** Returns the first n results. */
  async take(n: number): Promise<Doc[]> {
    if (!Number.isInteger(n) || n < 0) {
      throw new Error(`take(n) expects a non-negative integer, got ${n}`);
    }
    return this.execute().slice(0, n);
  }

  /** Returns the first result, or null when there is none. */
  async first(): Promise<Doc | null> {
    return this.execute()[0] ?? null;
  }

  /**
   * Returns the single result.
   * - 0 rows: returns null (like Convex, so callers can "create a default when
   *   nothing is configured");
   * - multiple rows: throws.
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

  /** Reads a page. */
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

  /** Supports `for await (const doc of query)`. */
  async *[Symbol.asyncIterator](): AsyncIterator<Doc> {
    for (const doc of this.execute()) yield doc;
  }

  // --------------------------------------------------------------------------
  // Internal execution logic
  // --------------------------------------------------------------------------

  private execute(): Doc[] {
    const table = this.tx.store.getTable(this.tableName);
    const index = this.index;

    // Full-text search: use the persisted inverted index when possible, and fall
    // back to a document scan when the transaction has uncommitted writes so
    // read-your-writes holds.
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
      // Read-only query: narrow by equality with the index. Without equality
      // conditions this degrades to reading the whole index.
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
      // With uncommitted writes in the transaction the index entries may be
      // stale. Scan the full table with the overlay merged in so the
      // read-your-writes semantics stay correct.
      candidates = this.tx.scan(this.tableName);
    }

    // Index constraints are evaluated in JS to preserve Convex value ordering.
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
      // Like Convex: when index fields tie, `_creationTime` is the stable
      // tiebreaker, and the document ID is compared last.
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
    // Search results are ordered by relevance, so the cursor cannot be located
    // by index fields; find the position by document ID instead, which keeps
    // `.paginate()` working on search queries too.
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

    // `all` is already sorted in the current direction; cursor positioning must
    // respect that direction, otherwise paging a desc query resumes from the
    // wrong position.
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
 * Encodes pagination cursors with standard Base64.
 *
 * `btoa` only accepts Latin-1 characters while cursors may contain arbitrary
 * Unicode strings, so the value is encoded as UTF-8 first and then Base64,
 * preventing non-ASCII document fields from breaking pagination.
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
 * Component-scoped wrapper around a DocumentStore.
 *
 * A Convex component has its own table namespace but shares the same Durable
 * Object SQLite. This maps component table names to `<component>/<table>` and
 * delegates the actual reads and writes to the parent DocumentStore, reusing the
 * same transaction lock, commit version and sync notifications.
 */
export class ScopedDocumentStore {
  constructor(
    private readonly parent: DocumentStore,
    private readonly componentName: string,
  ) {}

  private scopedName(name: string): string {
    // `getTableByNumber` returns the parent table name that already carries the
    // prefix; do not prefix it twice.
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
   * Index lookups on component tables.
   *
   * QueryBuilder calls the index methods of the store directly; the
   * ScopedDocumentStore only maps table names to the physical, component-prefixed
   * tables, while the index entries themselves are still maintained by the parent
   * store.
   */
  findIndexDocIds(
    table: TableInfo,
    index: IndexInfo,
    field: string,
    value: unknown,
  ): Set<string> {
    return this.parent.findIndexDocIds(table, index, field, value);
  }

  /** Returns all document IDs under an index (forwarded by the scoped store). */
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

  /** Component vector index on D1: forwards to the persisted vector table of the parent store. */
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

  /** Component search index on D1: forwards to the persisted inverted table of the parent store. */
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

  /** The parent store is already initialized; the scoped wrapper needs no table creation of its own. */
  initialize(): void {}
}
