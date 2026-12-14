/**
 * ============================================================================
 * `ctx.db` 实现：查询构建器 + 写入器
 * ============================================================================
 *
 * 目标是覆盖官方 Convex 里最常用的一组 API：
 *
 * - 读：`db.get(id)`、`db.query(table)`、`.withIndex(name, q => q.eq(...))`、
 *   `.filter(q => q.eq(...))`、`.order("asc" | "desc")`、
 *   `.collect()` / `.take(n)` / `.first()` / `.unique()`；
 * - 写：`db.insert(table, value)`、`db.patch(id, value)`、
 *   `db.replace(id, value)`、`db.delete(id)`。
 *
 * 事务内的读会看到本事务尚未提交的写入（通过 PendingState 覆盖层实现），
 * 因此「先 insert 再 query」在同一个 mutation 里行为正确。
 */

import { getTableInfo, type SchemaInfo } from "./schema.ts";
import {
  type ConvexDocument,
  createDocumentId,
  type DocumentStore,
  type WriteOperation,
} from "./store.ts";
import { validateValue } from "./validation.ts";
import { compareValues } from "./values.ts";

/** 事务内尚未提交的写入。 */
export interface PendingState {
  /** docId -> { 所属表, 文档或 null（删除） }。 */
  entries: Map<string, { table: string; doc: ConvexDocument | null }>;
  /** 按顺序提交的写操作。 */
  operations: WriteOperation[];
}

/** 创建一次事务的待写集合。 */
export function createPendingState(): PendingState {
  return { entries: new Map(), operations: [] };
}

/** 过滤器表达式节点。 */
class FilterExpression {
  readonly op: string;
  readonly value?: unknown;
  readonly args?: FilterExpression[];

  constructor(op: string, value?: unknown, args?: FilterExpression[]) {
    this.op = op;
    this.value = value;
    this.args = args;
  }
}

/** 判断一个值是否是过滤器表达式。 */
function isFilterExpression(value: unknown): value is FilterExpression {
  return value instanceof FilterExpression;
}

/** 过滤器构建器，对应 `.filter((q) => ...)` 里的 `q`。 */
export class FilterBuilder {
  /** 引用文档字段。 */
  field(name: string): FilterExpression {
    return new FilterExpression("field", name);
  }

  eq(a: unknown, b: unknown): FilterExpression {
    return new FilterExpression("eq", undefined, [
      toExpression(a),
      toExpression(b),
    ]);
  }

  neq(a: unknown, b: unknown): FilterExpression {
    return new FilterExpression("neq", undefined, [
      toExpression(a),
      toExpression(b),
    ]);
  }

  gt(a: unknown, b: unknown): FilterExpression {
    return new FilterExpression("gt", undefined, [
      toExpression(a),
      toExpression(b),
    ]);
  }

  gte(a: unknown, b: unknown): FilterExpression {
    return new FilterExpression("gte", undefined, [
      toExpression(a),
      toExpression(b),
    ]);
  }

  lt(a: unknown, b: unknown): FilterExpression {
    return new FilterExpression("lt", undefined, [
      toExpression(a),
      toExpression(b),
    ]);
  }

  lte(a: unknown, b: unknown): FilterExpression {
    return new FilterExpression("lte", undefined, [
      toExpression(a),
      toExpression(b),
    ]);
  }

  and(...args: FilterExpression[]): FilterExpression {
    return new FilterExpression("and", undefined, args.map(toExpression));
  }

  or(...args: FilterExpression[]): FilterExpression {
    return new FilterExpression("or", undefined, args.map(toExpression));
  }
}

function toExpression(value: unknown): FilterExpression {
  return isFilterExpression(value)
    ? value
    : new FilterExpression("literal", value);
}

/** 计算过滤器表达式。 */
function evaluate(expression: FilterExpression, doc: ConvexDocument): unknown {
  switch (expression.op) {
    case "literal":
      return expression.value;
    case "field":
      return doc[expression.value as string];
    case "and":
      return (expression.args ?? []).every((arg) =>
        Boolean(evaluate(arg, doc)),
      );
    case "or":
      return (expression.args ?? []).some((arg) => Boolean(evaluate(arg, doc)));
    default: {
      const [left, right] = expression.args ?? [];
      if (!left || !right) return false;
      const a = evaluate(left, doc);
      const b = evaluate(right, doc);
      switch (expression.op) {
        case "eq":
          return compareValues(a, b) === 0;
        case "neq":
          return compareValues(a, b) !== 0;
        case "gt":
          return compareValues(a, b) > 0;
        case "gte":
          return compareValues(a, b) >= 0;
        case "lt":
          return compareValues(a, b) < 0;
        case "lte":
          return compareValues(a, b) <= 0;
        default:
          throw new Error(`Unsupported filter operator: ${expression.op}`);
      }
    }
  }
}

/** `withIndex(name, q => q.eq(...))` 里的 `q`。 */
export class IndexRangeBuilder {
  /** 已经匹配过的字段，用于校验「按索引字段顺序等值」的约束。 */
  private readonly matched: string[] = [];
  private readonly indexName: string;
  private readonly indexFields: string[];
  private readonly onEq: (field: string, value: unknown) => void;

  constructor(
    indexName: string,
    indexFields: string[],
    onEq: (field: string, value: unknown) => void,
  ) {
    this.indexName = indexName;
    this.indexFields = indexFields;
    this.onEq = onEq;
  }

  /**
   * 索引等值匹配。
   *
   * Convex 要求按索引字段声明顺序使用前缀匹配；这里同样校验，
   * 避免写错字段顺序却静默返回错误结果。
   */
  eq(field: string, value: unknown): IndexRangeBuilder {
    const position = this.matched.length;
    const expected = this.indexFields[position];
    if (expected === undefined) {
      throw new Error(`Index "${this.indexName}" has no more fields to match`);
    }
    if (field !== expected) {
      throw new Error(
        `Index "${this.indexName}" expects field "${expected}" at position ${position}, got "${field}"`,
      );
    }
    this.matched.push(field);
    this.onEq(field, value);
    return this;
  }
}

/**
 * 查询对象。
 *
 * `load()` 由调用方注入：读事务从存储读取，写事务会额外叠加未提交状态。
 */
export class DocumentQuery {
  private readonly filters: Array<{ field: string; value: unknown }> = [];
  private readonly customFilters: FilterExpression[] = [];
  private orderDirection: "asc" | "desc" = "asc";
  private indexFields: string[] = [];
  private readonly table: string;
  private readonly schema: SchemaInfo;
  private readonly load: () => Promise<ConvexDocument[]>;

  constructor(
    table: string,
    schema: SchemaInfo,
    load: () => Promise<ConvexDocument[]>,
  ) {
    this.table = table;
    this.schema = schema;
    this.load = load;
  }

  /** 使用某个索引；未声明的索引直接报错。 */
  withIndex(
    name: string,
    range?: (builder: IndexRangeBuilder) => IndexRangeBuilder,
  ): DocumentQuery {
    const info = getTableInfo(this.schema, this.table);
    const index = info.indexes.get(name);
    if (!index) {
      throw new Error(
        `Index "${name}" is not defined on table "${this.table}"` +
          (info.indexes.size > 0
            ? ` (indexes: ${[...info.indexes.keys()].join(", ")})`
            : ""),
      );
    }
    this.indexFields = [...index.fields];
    range?.(
      new IndexRangeBuilder(name, index.fields, (field, value) => {
        this.filters.push({ field, value });
      }),
    );
    return this;
  }

  /** 追加过滤条件。 */
  filter(
    predicate: (builder: FilterBuilder) => FilterExpression,
  ): DocumentQuery {
    this.customFilters.push(predicate(new FilterBuilder()));
    return this;
  }

  /** 排序方向；未使用索引时按 `_creationTime`。 */
  order(direction: "asc" | "desc"): DocumentQuery {
    this.orderDirection = direction;
    return this;
  }

  /** 收集全部结果。 */
  async collect(): Promise<ConvexDocument[]> {
    const docs = filterAndSort(
      await this.load(),
      this.filters,
      this.customFilters,
      this.indexFields,
      this.orderDirection,
    );
    return docs;
  }

  /** 最多取 n 条。 */
  async take(count: number): Promise<ConvexDocument[]> {
    const docs = await this.collect();
    return docs.slice(0, Math.max(0, count));
  }

  /** 第一条，没有则为 null。 */
  async first(): Promise<ConvexDocument | null> {
    const docs = await this.take(1);
    return docs[0] ?? null;
  }

  /** 恰好一条；0 条或多条都会抛错（与官方语义一致）。 */
  async unique(): Promise<ConvexDocument | null> {
    const docs = await this.take(2);
    if (docs.length > 1) {
      throw new Error(
        `unique() query on table "${this.table}" returned more than one document`,
      );
    }
    return docs[0] ?? null;
  }
}

/** 过滤 + 排序；索引只影响排序字段，过滤逻辑统一在内存里。 */
function filterAndSort(
  docs: ConvexDocument[],
  filters: Array<{ field: string; value: unknown }>,
  customFilters: FilterExpression[],
  indexFields: string[],
  direction: "asc" | "desc",
): ConvexDocument[] {
  const filtered = docs.filter((doc) => {
    for (const filter of filters) {
      if (compareValues(doc[filter.field], filter.value) !== 0) return false;
    }
    for (const expression of customFilters) {
      if (!evaluate(expression, doc)) return false;
    }
    return true;
  });

  // Convex 索引在显式字段后自动追加 `_creationTime`；只用 _id 打破平局会
  // 让同索引值的记录顺序不稳定（创建时间与随机 ID 顺序无关）。
  const sortFields =
    indexFields.length > 0
      ? [...new Set([...indexFields, "_creationTime"])]
      : ["_creationTime"];
  filtered.sort((a, b) => {
    for (const field of sortFields) {
      const result = compareValues(a[field], b[field]);
      if (result !== 0) return result;
    }
    return compareValues(a._id, b._id);
  });
  if (direction === "desc") filtered.reverse();
  return filtered;
}

/** 只读数据库句柄。 */
export class DatabaseReader {
  protected readonly store: DocumentStore;
  protected readonly schema: SchemaInfo;
  protected readonly pending?: PendingState;
  /**
   * 组件的物理表前缀（例如 `counter` / `counter/notes`）。
   *
   * 根应用为空字符串，物理表名就是 schema 里的表名；组件把表写进
   * `<prefix>/<table>`，从而与根应用及其它组件隔离，但共享同一个 SQL 库。
   */
  protected readonly namespace: string;

  constructor(
    store: DocumentStore,
    schema: SchemaInfo,
    pending?: PendingState,
    namespace = "",
  ) {
    this.store = store;
    this.schema = schema;
    this.pending = pending;
    this.namespace = namespace.replace(/^\/+|\/+$/g, "");
  }

  /** 本地表名 → 物理表名。 */
  protected physicalTable(table: string): string {
    return this.namespace ? `${this.namespace}/${table}` : table;
  }

  /** 判断一个物理表名是否属于当前命名空间。 */
  private ownsTable(physical: string): boolean {
    return this.namespace === ""
      ? true
      : physical.startsWith(`${this.namespace}/`);
  }

  /** 按 ID 读取文档；不存在返回 null。 */
  async get(id: string): Promise<ConvexDocument | null> {
    if (typeof id !== "string" || id.length === 0) {
      throw new Error("db.get(id) requires a non-empty document id");
    }
    const pendingEntry = this.pending?.entries.get(id);
    if (pendingEntry) {
      // 事务内的条目按物理表名保存；不属于当前命名空间时视为不存在。
      return this.ownsTable(pendingEntry.table) ? pendingEntry.doc : null;
    }
    const table = await this.store.findTable(id);
    if (!table || !this.ownsTable(table)) return null;
    return this.store.get(table, id);
  }

  /** 查询一张表。 */
  query(table: string): DocumentQuery {
    getTableInfo(this.schema, table);
    return new DocumentQuery(table, this.schema, () => this.loadTable(table));
  }

  /** 读取整表（含事务内未提交的改动）。 */
  protected async loadTable(table: string): Promise<ConvexDocument[]> {
    const physical = this.physicalTable(table);
    const merged = new Map<string, ConvexDocument>();
    for (const doc of await this.store.scan(physical)) merged.set(doc._id, doc);
    if (this.pending) {
      for (const [id, entry] of this.pending.entries) {
        if (entry.table !== physical) continue;
        if (entry.doc) merged.set(id, entry.doc);
        else merged.delete(id);
      }
    }
    return [...merged.values()];
  }
}

/** 事务内可写的数据库句柄。 */
export class DatabaseWriter extends DatabaseReader {
  private readonly state: PendingState;

  constructor(
    store: DocumentStore,
    schema: SchemaInfo,
    state: PendingState,
    namespace = "",
  ) {
    super(store, schema, state, namespace);
    this.state = state;
  }

  /** 插入文档，返回新 ID。 */
  insert(table: string, value: Record<string, unknown>): string {
    const info = getTableInfo(this.schema, table);
    const physical = this.physicalTable(table);
    const id = createDocumentId();
    const doc: ConvexDocument = {
      _id: id,
      _creationTime: Date.now(),
      ...value,
    };
    // 防止用户值覆盖系统字段：`_id` / `_creationTime` 一律由存储层决定。
    doc._id = id;
    delete (doc as { _creationTime?: number })._creationTime;
    doc._creationTime = Date.now();
    this.validateDocument(table, info, doc);
    this.state.entries.set(id, { table: physical, doc });
    this.state.operations.push({
      kind: "insert",
      table: physical,
      id,
      creationTime: doc._creationTime,
      data: JSON.stringify(doc),
    });
    return id;
  }

  /** 读取必存在的文档，供 patch / replace / delete 使用。 */
  private async require(
    id: string,
  ): Promise<{ table: string; doc: ConvexDocument }> {
    const table =
      this.state.entries.get(id)?.table ?? (await this.store.findTable(id));
    if (!table) throw new Error(`Document "${id}" not found`);
    // 组件不能通过 ID 改到别的命名空间的文档。
    if (this.namespace && !table.startsWith(`${this.namespace}/`)) {
      throw new Error(`Document "${id}" not found`);
    }
    const doc = await this.get(id);
    if (!doc) throw new Error(`Document "${id}" not found`);
    return { table, doc };
  }

  /** 局部更新。 */
  async patch(id: string, value: Record<string, unknown>): Promise<void> {
    const { table, doc } = await this.require(id);
    const next: ConvexDocument = {
      ...doc,
      ...value,
      _id: doc._id,
      _creationTime: doc._creationTime,
    };
    this.put(table, next, "replace");
  }

  /** 整体替换（保留 `_id` / `_creationTime`）。 */
  async replace(id: string, value: Record<string, unknown>): Promise<void> {
    const { table, doc } = await this.require(id);
    const next: ConvexDocument = {
      ...value,
      _id: doc._id,
      _creationTime: doc._creationTime,
    };
    this.put(table, next, "replace");
  }

  /** 删除。 */
  async delete(id: string): Promise<void> {
    const { table } = await this.require(id);
    this.state.entries.set(id, { table, doc: null });
    this.state.operations.push({ kind: "delete", table, id });
  }

  /** 按表声明校验文档字段；系统字段由存储层维护，不参与校验。 */
  private validateDocument(
    table: string,
    info: { validator?: unknown },
    doc: ConvexDocument,
  ): void {
    if (!info.validator) return;
    const fields: Record<string, unknown> = { ...doc };
    delete fields._id;
    delete fields._creationTime;
    try {
      validateValue(info.validator as never, fields, `document in "${table}"`);
    } catch (error) {
      throw new Error(
        `Document does not match the schema for table "${table}": ` +
          (error instanceof Error ? error.message : String(error)),
      );
    }
  }

  private put(
    table: string,
    doc: ConvexDocument,
    kind: "insert" | "replace",
  ): void {
    const logical =
      this.namespace && table.startsWith(this.namespace + "/")
        ? table.slice(this.namespace.length + 1)
        : table;
    const info = this.schema.tables.get(logical);
    if (info) this.validateDocument(logical, info, doc);
    this.state.entries.set(doc._id, { table, doc });
    this.state.operations.push({
      kind,
      table,
      id: doc._id,
      creationTime: doc._creationTime,
      data: JSON.stringify(doc),
    });
  }
}
