import {
  compareValuesSafe,
  convexToJson,
  jsonToConvex,
  validateDocument,
} from "./values.ts";
import { getIndex, getTable, type IndexInfo, type SchemaInfo, type TableInfo } from "./schema.ts";
import { decodeDocumentId, newDocumentId } from "./id-codec.ts";
import type { SqlExecutor } from "./sql.ts";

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
type PendingWrite =
  | { kind: "put"; tableNumber: number; id: string; doc: Doc }
  | { kind: "delete"; tableNumber: number; id: string };

/** SQLite 中保存文档的列。`data` 是 Convex JSON 编码后的字符串。 */
interface DocumentRow {
  id: string;
  creation_time: number;
  data: string;
}

/** SQLite 中保存索引条目的列。 */
interface IndexEntryRow {
  doc_id: string;
}

const META_COMMIT_TS = "commit_ts";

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
    }

    this.initialized = true;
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
export class Transaction {
  private readonly overlay = new Map<
    string,
    { tableNumber: number; tableName: string; id: string; doc: Doc | null }
  >();
  private readonly writes = new Map<string, PendingWrite>();

  constructor(
    readonly store: DocumentStore,
    readonly commitTs: number,
    readonly readOnly = false,
  ) {}

  /** 把表名解析成表号，供 `v.id(...)` 校验使用。 */
  private get validationContext() {
    return {
      tableNumber: (tableName: string) => this.store.findTable(tableName)?.number,
    };
  }

  private key(tableNumber: number, id: string): string {
    return `${tableNumber}:${id}`;
  }

  /** 读取文档（含未提交写入）。 */
  get(tableName: string, id: string): Doc | null {
    const table = this.store.getTable(tableName);
    const pending = this.overlay.get(this.key(table.number, id));
    if (pending) return pending.doc;
    return this.store.get(table, id);
  }

  /** 通过 ID 反查表并读取。对应 `ctx.db.get(id)` 的新版 API。 */
  getById(id: string): Doc | null {
    const decoded = decodeDocumentId(id);
    const table = this.store.getTableByNumber(decoded.tableNumber);
    if (!table) {
      throw new Error(`Document ID belongs to an unknown table (number ${decoded.tableNumber})`);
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
    return [...merged.values()];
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
    this.writes.set(`${table.number}:${id}`, {
      kind: "put",
      tableNumber: table.number,
      id,
      doc: next,
    });
  }

  replace(tableName: string, id: string, document: Record<string, unknown>): void {
    this.assertWritable();
    if (!document || typeof document !== "object" || Array.isArray(document)) {
      throw new Error(`Replace on "${tableName}" expects a document object`);
    }
    if ("_id" in document || "_creationTime" in document) {
      throw new Error("Cannot replace system fields (_id, _creationTime)");
    }
    const table = this.store.getTable(tableName);
    const current = this.get(tableName, id);
    if (!current) {
      throw new Error(`Document ${id} not found in table "${tableName}"`);
    }
    const next: Doc = {
      ...document,
      _id: id,
      _creationTime: current._creationTime,
    };
    validateDocument(table.validator, next, table.name, this.validationContext);
    this.setOverlay(table, id, next);
    this.writes.set(`${table.number}:${id}`, {
      kind: "put",
      tableNumber: table.number,
      id,
      doc: next,
    });
  }

  delete(tableName: string, id: string): void {
    this.assertWritable();
    const table = this.store.getTable(tableName);
    const current = this.get(tableName, id);
    if (!current) {
      throw new Error(`Document ${id} not found in table "${tableName}"`);
    }
    this.setOverlay(table, id, null);
    this.writes.set(`${table.number}:${id}`, {
      kind: "delete",
      tableNumber: table.number,
      id,
    });
  }

  /** 当前事务是否有未提交写入。查询执行器用它决定能否安全地使用索引。 */
  hasPendingWrites(): boolean {
    return this.overlay.size > 0;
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

type ComparisonOp = "eq" | "neq" | "lt" | "lte" | "gt" | "gte";

interface Constraint {
  field: string;
  op: ComparisonOp;
  value: unknown;
}

type Expression =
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

function evaluateExpression(expression: Expression, doc: Doc): unknown {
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
      return expression.expressions.every((item) => Boolean(evaluateExpression(item, doc)));
    case "or":
      return expression.expressions.some((item) => Boolean(evaluateExpression(item, doc)));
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
    next.constraints = [...this.constraints];
    next.filterExpression = this.filterExpression;
    next.orderDirection = this.orderDirection;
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
   * - 0 条：抛错；
   * - 多条：抛错；
   * 与 Convex 的 `.unique()` 语义一致。
   */
  async unique(): Promise<Doc> {
    const results = this.execute();
    if (results.length === 0) {
      throw new Error(`unique() found no documents in table "${this.tableName}"`);
    }
    if (results.length > 1) {
      throw new Error(
        `unique() found multiple documents (${results.length}) in table "${this.tableName}"`,
      );
    }
    return results[0]!;
  }

  /** 分页读取。 */
  async paginate(options: PaginationOptions): Promise<PaginationResult<Doc>> {
    if (!Number.isInteger(options.numItems) || options.numItems <= 0) {
      throw new Error(`paginate({ numItems }) must be a positive integer, got ${options.numItems}`);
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
    let candidates: Doc[];

    if (index && !index.virtual && !this.tx.hasPendingWrites()) {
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
        compareConstraint(fieldValue(doc, constraint.field), constraint.op, constraint.value),
      ),
    );

    if (this.filterExpression) {
      results = results.filter((doc) => Boolean(evaluateExpression(this.filterExpression!, doc)));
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
        ? Object.fromEntries(this.index.fields.map((field, i) => [field, decodedFields[i]]))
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

function compareConstraint(value: unknown, op: ComparisonOp, expected: unknown): boolean {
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
