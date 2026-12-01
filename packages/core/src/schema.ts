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

export interface TableInfo {
  name: string;
  /** 稳定表号；会编码进文档 ID，并在数据库启动时持久化。 */
  number: number;
  indexes: Map<string, IndexInfo>;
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

interface RawTableExport {
  indexes?: RawIndex[];
  stagedDbIndexes?: RawIndex[];
  searchIndexes?: unknown[];
  vectorIndexes?: unknown[];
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

    for (const index of exported.indexes ?? []) {
      if (!Array.isArray(index.fields) || index.fields.length === 0) continue;
      indexes.set(index.indexDescriptor, {
        name: index.indexDescriptor,
        fields: [...index.fields],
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
