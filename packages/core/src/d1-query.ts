/**
 * ============================================================================
 * 全异步 D1 查询路径
 * ============================================================================
 *
 * `AsyncCachedDocumentStore` 同时提供同步 mirror（dashboard 用）和异步方法；
 * 这里实现 D1 模式真正执行用户 query / mutation 的事务与 QueryBuilder：
 *
 * - 所有读取通过 `await store.scanAsync/getAsync` 直读 D1，不再依赖 mirror；
 * - mutation 在内存 overlay 中完成 schema 校验，提交时 `await commitAsync`；
 * - QueryBuilder 的 `collect/take/first/unique/paginate` 全部走 async；
 * - 索引仅作为语义校验，执行时使用 D1 扫描，保证正确性优先。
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
/** D1 异步事务需要的最小 store 接口；ScopedDocumentStore 也实现了它。 */
export interface D1AsyncStoreLike {
  readonly isAsync: true;
  getTable(name: string): TableInfo;
  findTable(name: string): TableInfo | undefined;
  getTableByNumber(number: number): TableInfo | undefined;
  getAsync(table: TableInfo, id: string): Promise<Doc | null>;
  scanAsync(table: TableInfo): Promise<Doc[]>;
  commitAsync(writes: Iterable<PendingWrite>, timestamp: number): Promise<void>;
  /** 通过 D1 持久化倒排索引查候选文档；未实现时回退到扫描。 */
  searchDocIds?(
    table: TableInfo,
    index: import("./schema.ts").SearchIndexInfo,
    tokens: string[],
    filters: Array<{ field: string; valueJson: string }>,
  ): Promise<Set<string> | null>;
  /** 持久化向量索引；未实现时 vectorSearch 回退到扫描。 */
  vectorEntries?(
    table: TableInfo,
    index: import("./schema.ts").VectorIndexInfo,
  ): Promise<Array<{ docId: string; vector: number[]; bytes: number }> | null>;
}

/** D1 异步事务：overlay 与同步 Transaction 相同，但读取 / 提交是 async。 */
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
      // 忽略不可序列化的统计失败。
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

/** D1 异步 QueryBuilder；API 与同步 QueryBuilder 完全一致。 */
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
   * 选择全文搜索索引；字段校验与同步 QueryBuilder 共用同一套
   * SearchIndexBuilder，保证 D1 / SQLite 语义一致。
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
   * 返回唯一一条结果。
   *
   * 与 Convex / SQLite 路径保持一致：0 条返回 null（不是抛错），
   * 多条才说明索引 / 唯一约束被破坏。Convex Auth 等官方组件大量使用
   * `.unique()` 做“查不到就创建”的判断，这里抛错会直接让注册失败。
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
