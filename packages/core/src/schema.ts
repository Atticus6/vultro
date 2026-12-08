import type { AnyValidator } from "./values.ts";

/**
 * ============================================================================
 * Schema normalization
 * ============================================================================
 *
 * Users still define schemas the official Convex way:
 *
 * ```ts
 * export default defineSchema({
 *   messages: defineTable({
 *     body: v.string(),
 *   }).index("by_body", ["body"]),
 * });
 * ```
 *
 * The `TableDefinition` returned by the official `defineTable()` exposes `export()`
 * and `validator`, which is all the runtime needs:
 * - table names and index fields;
 * - document validators;
 * so we do not need Convex's server implementation, nor `@concavejs/*`.
 */

export interface IndexInfo {
  name: string;
  fields: string[];
  /**
   * Virtual indexes don't maintain separate index entries; they sort/filter directly on
   * documents. Convex's built-in `by_creation_time` and `by_id` fall into this category.
   */
  virtual?: boolean;
}

export interface SearchIndexInfo {
  name: string;
  /** The field being searched. Convex allows one searchField per index. */
  searchField: string;
  /** Fields that can be further filtered with `.eq()` after `search()`. */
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
  /** Stable table number; encoded into document IDs and persisted at database startup. */
  number: number;
  indexes: Map<string, IndexInfo>;
  /** Convex `searchIndex()` declaration; used at query time via `withSearchIndex`. */
  searchIndexes?: Map<string, SearchIndexInfo>;
  /** Convex `vectorIndex()` declaration; used at query time via `ctx.vectorSearch`. */
  vectorIndexes?: Map<string, VectorIndexInfo>;
  /** Document validator (excludes `_id` / `_creationTime`). */
  validator?: AnyValidator;
}

export interface SchemaInfo {
  tables: Map<string, TableInfo>;
  /** Table names in declaration order, so table numbers are assigned deterministically. */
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
 * Normalize the output of `defineSchema()` into the `SchemaInfo` used at runtime.
 *
 * Also accepts plain hand-written objects in tests:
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

    // Search indexes are stored separately: they don't participate in regular withIndex
    // field-range queries, instead, withSearchIndex uses full-text matching +
    // filterFields equality filters.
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

    // Vector and search indexes are kept separate: `ctx.vectorSearch` reads `vectorField`,
    // then validates against `dimensions` before computing similarity.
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

    // Convex always supports sorting by creation time. Expose it as a virtual index,
    // so `withIndex("by_creation_time")` works like a real index too.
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
      number: 0, // The real table number is assigned in DocumentStore.initialize()
      indexes,
      searchIndexes,
      vectorIndexes,
      validator: table.validator,
    });
    info.order.push(name);
  }
  return info;
}

/** Look up table info by name; give a readable error if it doesn't exist. */
export function getTable(schema: SchemaInfo, tableName: string): TableInfo {
  const table = schema.tables.get(tableName);
  if (!table) {
    const available = [...schema.tables.keys()].join(", ") || "(none)";
    throw new Error(`Table "${tableName}" is not in this schema. Tables: ${available}`);
  }
  return table;
}

/** Look up a search index by name; on a miss, lists the table's search indexes. */
export function getSearchIndex(table: TableInfo, indexName: string): SearchIndexInfo {
  const index = table.searchIndexes?.get(indexName);
  if (!index) {
    const available = [...(table.searchIndexes?.keys() ?? [])].join(", ") || "(none)";
    throw new Error(
      `Search index "${indexName}" is not defined on table "${table.name}". Search indexes: ${available}`,
    );
  }
  return index;
}

/** Look up a vector index by name; on a miss, lists the table's vector indexes. */
export function getVectorIndex(table: TableInfo, indexName: string): VectorIndexInfo {
  const index = table.vectorIndexes?.get(indexName);
  if (!index) {
    const available = [...(table.vectorIndexes?.keys() ?? [])].join(", ") || "(none)";
    throw new Error(
      `Vector index "${indexName}" is not defined on table "${table.name}". Vector indexes: ${available}`,
    );
  }
  return index;
}

/** Look up an index by name; on a miss, lists the indexes on the table. */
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
