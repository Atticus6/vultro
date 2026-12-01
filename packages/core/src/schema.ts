import type { AnyValidator } from "./values.ts";

/**
 * ============================================================================
 * Schema 归一化
 * ============================================================================
 *
 * 用户仍然使用官方 Convex 的写法定义 schema：
 *
 * ```ts
 * export default defineSchema({
 *   messages: defineTable({
 *     body: v.string(),
 *   }).index("by_body", ["body"]),
 * });
 * ```
 *
 * 官方 `defineTable()` 返回的 `TableDefinition` 暴露了 `export()` 和
 * `validator`，足够运行时读取：
 * - 表名与索引字段；
 * - 文档校验器；
 * 因此我们不需要依赖 Convex 服务端实现，也不需要 `@concavejs/*`。
 */

export interface IndexInfo {
  name: string;
  fields: string[];
  /**
   * 虚拟索引不会单独维护索引条目，而是直接在文档上排序/过滤。
   * Convex 内建的 `by_creation_time` 与 `by_id` 就属于这一类。
   */
  virtual?: boolean;
}

export interface SearchIndexInfo {
  name: string;
  /** 被全文搜索的字段。Convex 每个搜索索引只有一个 searchField。 */
  searchField: string;
  /** 可在 `search()` 后继续 `.eq()` 过滤的字段。 */
  filterFields: string[];
}

export interface VectorIndexInfo {
  name: string;
  vectorField: string;
  dimensions: number;
  filterFields: string[];
}

export interface TableInfo {
  name: string;
  /** 稳定表号；会编码进文档 ID，并在数据库启动时持久化。 */
  number: number;
  indexes: Map<string, IndexInfo>;
  /** Convex `searchIndex()` 声明；查询时通过 `withSearchIndex` 使用。 */
  searchIndexes?: Map<string, SearchIndexInfo>;
  /** Convex `vectorIndex()` 声明；查询时通过 `ctx.vectorSearch` 使用。 */
  vectorIndexes?: Map<string, VectorIndexInfo>;
  /** 文档校验器（不包含 `_id` / `_creationTime`）。 */
  validator?: AnyValidator;
}

export interface SchemaInfo {
  tables: Map<string, TableInfo>;
  /** 按声明顺序保存表名，用于确定性地分配表号。 */
  order: string[];
}

interface RawIndex {
  indexDescriptor: string;
  fields: string[];
}

interface RawSearchIndex {
  indexDescriptor: string;
  searchField: string;
  filterFields?: string[];
}

interface RawVectorIndex {
  indexDescriptor: string;
  vectorField: string;
  dimensions: number;
  filterFields?: string[];
}

interface RawTableExport {
  indexes?: RawIndex[];
  stagedDbIndexes?: RawIndex[];
  searchIndexes?: RawSearchIndex[];
  stagedSearchIndexes?: RawSearchIndex[];
  vectorIndexes?: RawVectorIndex[];
  stagedVectorIndexes?: RawVectorIndex[];
}

interface RawTable {
  validator?: AnyValidator;
  export?: () => RawTableExport;
}

interface RawSchema {
  tables?: Record<string, RawTable>;
  export?: () => string;
}

/**
 * 把 `defineSchema()` 的结果归一化成运行时使用的 `SchemaInfo`。
 *
 * 同时也接受测试里手写的普通对象：
 * ```ts
 * { tables: { messages: { validator, export: () => ({ indexes: [...] }) } } }
 * ```
 */
export function readSchema(schema: RawSchema | undefined): SchemaInfo {
  const info: SchemaInfo = { tables: new Map(), order: [] };
  if (!schema?.tables) return info;

  for (const [name, table] of Object.entries(schema.tables)) {
    const exported = table.export?.() ?? {};
    const indexes = new Map<string, IndexInfo>();
    const searchIndexes = new Map<string, SearchIndexInfo>();
    const vectorIndexes = new Map<string, VectorIndexInfo>();

    for (const index of exported.indexes ?? []) {
      if (!Array.isArray(index.fields) || index.fields.length === 0) continue;
      indexes.set(index.indexDescriptor, {
        name: index.indexDescriptor,
        fields: [...index.fields],
      });
    }

    // 搜索索引单独存放：它不参与普通 withIndex 的字段范围查询，
    // 而是由 withSearchIndex 走全文匹配 + filterFields 等值过滤。
    for (const index of [
      ...(exported.searchIndexes ?? []),
      ...(exported.stagedSearchIndexes ?? []),
    ]) {
      if (!index?.indexDescriptor || !index.searchField) continue;
      searchIndexes.set(index.indexDescriptor, {
        name: index.indexDescriptor,
        searchField: index.searchField,
        filterFields: [...(index.filterFields ?? [])],
      });
    }

    // 向量索引与搜索索引分开：ctx.vectorSearch 读取 vectorField，
    // 按 dimensions 校验后计算相似度。
    for (const index of [
      ...(exported.vectorIndexes ?? []),
      ...(exported.stagedVectorIndexes ?? []),
    ]) {
      if (!index?.indexDescriptor || !index.vectorField) continue;
      vectorIndexes.set(index.indexDescriptor, {
        name: index.indexDescriptor,
        vectorField: index.vectorField,
        dimensions: Number(index.dimensions ?? 0),
        filterFields: [...(index.filterFields ?? [])],
      });
    }

    // Convex 总是支持按创建时间排序。把它们暴露成虚拟索引，
    // 这样 `withIndex("by_creation_time")` 也能像真实索引用。
    if (!indexes.has("by_creation_time")) {
      indexes.set("by_creation_time", {
        name: "by_creation_time",
        fields: ["_creationTime"],
        virtual: true,
      });
    }
    if (!indexes.has("by_id")) {
      indexes.set("by_id", { name: "by_id", fields: ["_id"], virtual: true });
    }

    info.tables.set(name, {
      name,
      number: 0, // 真正的表号在 DocumentStore.initialize() 中分配
      indexes,
      searchIndexes,
      vectorIndexes,
      validator: table.validator,
    });
    info.order.push(name);
  }
  return info;
}

/** 按表名取表信息；不存在时给出可读的错误。 */
export function getTable(schema: SchemaInfo, tableName: string): TableInfo {
  const table = schema.tables.get(tableName);
  if (!table) {
    const available = [...schema.tables.keys()].join(", ") || "(none)";
    throw new Error(`Table "${tableName}" is not in this schema. Tables: ${available}`);
  }
  return table;
}

/** 按搜索索引名取信息；不存在时列出当前表可用的搜索索引。 */
export function getSearchIndex(
  table: TableInfo,
  indexName: string,
): SearchIndexInfo {
  const index = table.searchIndexes?.get(indexName);
  if (!index) {
    const available = [...(table.searchIndexes?.keys() ?? [])].join(", ") || "(none)";
    throw new Error(
      `Search index "${indexName}" is not defined on table "${table.name}". Search indexes: ${available}`,
    );
  }
  return index;
}

/** 按向量索引名取信息；不存在时列出当前表可用的向量索引。 */
export function getVectorIndex(
  table: TableInfo,
  indexName: string,
): VectorIndexInfo {
  const index = table.vectorIndexes?.get(indexName);
  if (!index) {
    const available = [...(table.vectorIndexes?.keys() ?? [])].join(", ") || "(none)";
    throw new Error(
      `Vector index "${indexName}" is not defined on table "${table.name}". Vector indexes: ${available}`,
    );
  }
  return index;
}

/** 按索引名取索引信息；不存在时列出当前表可用的索引。 */
export function getIndex(table: TableInfo, indexName: string): IndexInfo {
  const index = table.indexes.get(indexName);
  if (!index) {
    const available = [...table.indexes.keys()].join(", ") || "(none)";
    throw new Error(
      `Index "${indexName}" is not defined on table "${table.name}". Indexes: ${available}`,
    );
  }
  return index;
}
