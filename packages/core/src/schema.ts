/**
 * ============================================================================
 * Schema 定义（与官方 Convex 的 `convex/server` 用法一致）
 * ============================================================================
 *
 * 用户代码这样写：
 *
 * ```ts
 * import { defineSchema, defineTable } from "convex/server";
 * import { v } from "convex/values";
 *
 * export default defineSchema({
 *   messages: defineTable({
 *     room: v.string(),
 *     body: v.string(),
 *   }).index("by_room", ["room"]),
 * });
 * ```
 *
 * 本文件只做两件事：
 * 1. 提供与官方签名兼容的 `defineTable` / `defineSchema`；
 * 2. 把用户传入的 validator 归一化成内核使用的 `SchemaInfo`。
 *
 * 注意：这里**不复用**官方 `convex/server` 的实现 —— 官方实现会带上
 * 整套后端服务端的依赖；我们只需要读取表名、字段名与索引定义。
 */

/** 结构化的 validator（足够读取 v.object 的字段）。 */
export interface ValidatorLike {
  kind?: string;
  fields?: Record<string, ValidatorLike>;
  element?: ValidatorLike;
  members?: ValidatorLike[];
  key?: ValidatorLike;
  value?: ValidatorLike;
  tableName?: string;
  literalValue?: unknown;
  isOptional?: "required" | "optional";
  isConvexValidator?: true;
}

/** 单个索引的定义。 */
export interface IndexDefinition {
  /** 索引名，例如 `by_room`。 */
  name: string;
  /** 索引字段，顺序有意义（查询前必须按顺序全部等值匹配）。 */
  fields: string[];
  /**
   * 是否为「虚拟索引」。
   *
   * Convex 的 staged 索引（schema 已声明、但还没真正建好）只有描述没有
   * 物理索引；CLI 靠它区分「用户手写的 `_` 前缀索引」和「系统托管索引」。
   */
  virtual?: boolean;
}

/**
 * `defineTable()` 的返回值。
 *
 * 不可变设计：`index()` 返回新的表定义，因此同一个表定义可以被多次
 * `index()` 而互不影响（与官方行为一致）。
 */
export interface TableDefinition {
  _isTableDefinition: true;
  /** 用户传入的字段 validator（整体是个 v.object）。 */
  validator: ValidatorLike;
  /** 表字段名（从 v.object 读取；非 object 时为空数组）。 */
  fields: string[];
  /** 索引定义；表名不影响索引，索引在表内唯一。 */
  indexes: Map<string, IndexDefinition>;
  /** 声明一个索引，返回新的表定义。 */
  index(name: string, fields: string[]): TableDefinition;
}

/** `defineSchema()` 的返回值。 */
export interface SchemaDefinition {
  _isSchemaDefinition: true;
  tables: Record<string, TableDefinition>;
}

/** 内核使用的表信息。 */
export interface TableInfo {
  name: string;
  fields: string[];
  indexes: Map<string, IndexDefinition>;
  /** 原始字段 validator；dashboard 的 schema / shapes 接口需要它。 */
  validator?: ValidatorLike;
}

/** 内核使用的 schema 信息。 */
export interface SchemaInfo {
  /**
   * 表的声明顺序。
   *
   * 代码生成需要稳定输出顺序（就是用户 `defineSchema()` 里的书写顺序），
   * 因此单独保存一份，而不是依赖 `Map` 的迭代顺序。
   */
  order: string[];
  tables: Map<string, TableInfo>;
}

/** 判断一个值是否是 `defineTable()` 的返回值。 */
export function isTableDefinition(value: unknown): value is TableDefinition {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { _isTableDefinition?: boolean })._isTableDefinition === true
  );
}

/** 判断一个值是否是 `defineSchema()` 的返回值。 */
export function isSchemaDefinition(value: unknown): value is SchemaDefinition {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { _isSchemaDefinition?: boolean })._isSchemaDefinition === true
  );
}

/**
 * 读取表字段名。
 *
 * 官方 `defineTable` 接受两种写法：
 * - 字段对象字面量：`defineTable({ room: v.string() })`（最常见）；
 * - 单个 `v.object({...})`：其返回值带有 `fields` 映射。
 *
 * 其它 validator（如 `v.any()`）没有字段概念，返回空数组：表仍然可读写，
 * 只是没有可用的索引（因为索引必须引用字段）。
 */
function readValidatorFields(validator: unknown): string[] {
  const value = validator as ValidatorLike | undefined;
  if (!value) return [];
  if (value.kind === "object" && value.fields) {
    return Object.keys(value.fields);
  }
  if (
    typeof validator === "object" &&
    validator !== null &&
    !Array.isArray(validator)
  ) {
    // 字段对象字面量：键即字段名；过滤掉 `kind` 之类的内部键。
    return Object.keys(validator).filter(
      (key) => key !== "kind" && key !== "isConvexValidator",
    );
  }
  return [];
}

/** `defineTable` 接受字段对象字面量或单个 `v.object(...)`。 */
export type TableValidator = ValidatorLike | Record<string, unknown>;

/** 声明一张表；字段来自字段对象或 `v.object(...)`。 */
export function defineTable(input: TableValidator): TableDefinition {
  // 统一存成 object validator：官方 dashboard 的 schema / shapes 接口需要一个
  // 完整的 `{ kind: "object", fields }`，而用户最常写的是字段对象字面量。
  const raw = input as ValidatorLike;
  const validator: ValidatorLike =
    raw?.kind === "object"
      ? raw
      : {
          kind: "object",
          isConvexValidator: true,
          fields: (input as Record<string, ValidatorLike>) ?? {},
        };
  const fields = readValidatorFields(validator);
  return {
    _isTableDefinition: true,
    validator,
    fields,
    indexes: new Map(),
    index(name: string, indexFields: string[]): TableDefinition {
      // 索引字段必须是表字段，否则查询永远查不到数据，属于配置错误。
      for (const field of indexFields) {
        if (!fields.includes(field)) {
          throw new Error(
            `Index "${name}" references unknown field "${field}" (table fields: ${fields.join(", ")})`,
          );
        }
      }
      // 不可变：复制一份索引表再返回新定义。
      const indexes = new Map(this.indexes);
      indexes.set(name, { name, fields: [...indexFields] });
      return { ...this, indexes };
    },
  };
}

/** 声明整个 schema。 */
export function defineSchema(
  tables: Record<string, TableDefinition>,
): SchemaDefinition {
  for (const [name, table] of Object.entries(tables)) {
    if (!isTableDefinition(table)) {
      throw new Error(
        `Schema table "${name}" must be created with defineTable()`,
      );
    }
  }
  return { _isSchemaDefinition: true, tables };
}

/**
 * Convex 为每张表隐式提供的系统索引。
 *
 * 用户不需要声明，但查询 / 代码生成 / dashboard 都能用；正式 Convex 的
 * `DataModel` 里同样包含这两个索引。
 */
const SYSTEM_INDEXES: readonly IndexDefinition[] = [
  { name: "by_id", fields: ["_id"], virtual: true },
  { name: "by_creation_time", fields: ["_creationTime"], virtual: true },
];

/** 合并用户声明的索引与系统索引；用户显式声明同名索引时以用户为准。 */
function withSystemIndexes(
  indexes: Map<string, IndexDefinition>,
): Map<string, IndexDefinition> {
  const merged = new Map(indexes);
  for (const index of SYSTEM_INDEXES) {
    if (merged.has(index.name)) continue;
    merged.set(index.name, { ...index, fields: [...index.fields] });
  }
  return merged;
}

/**
 * 归一化 schema。
 *
 * 支持三种输入：
 * - `defineSchema()` 返回值（常规用法）；
 * - 已经是 `SchemaInfo`（内核内部，例如组件）；
 * - `undefined` / 空（没有 schema 的应用，所有表按任意字段处理）。
 */
export function normalizeSchema(schema: unknown): SchemaInfo {
  if (!schema) return { order: [], tables: new Map() };
  if (isSchemaDefinition(schema)) {
    const order = Object.keys(schema.tables);
    const tables = new Map<string, TableInfo>();
    for (const [name, table] of Object.entries(schema.tables)) {
      tables.set(name, {
        name,
        fields: [...table.fields],
        indexes: withSystemIndexes(new Map(table.indexes)),
        validator: table.validator,
      });
    }
    return { order, tables };
  }
  const candidate = schema as { order?: unknown; tables?: unknown };
  if (candidate.tables instanceof Map) {
    const tables = candidate.tables as Map<string, TableInfo>;
    // 已经是 SchemaInfo 时保留调用方给的顺序，但仍要补齐系统索引：
    // 组件传入的 SchemaInfo 可能只包含用户索引。
    const order = Array.isArray(candidate.order)
      ? candidate.order.map(String)
      : [...tables.keys()];
    const normalized = new Map<string, TableInfo>();
    for (const [name, table] of tables) {
      normalized.set(name, {
        ...table,
        indexes: withSystemIndexes(new Map(table.indexes)),
      });
    }
    return { order, tables: normalized };
  }
  // 官方 `convex/server` 的 defineSchema 返回普通对象：
  // `{ tables: { messages: { validator, indexes: [{ indexDescriptor, fields }] } } }`。
  // 为了能直接复用 Convex 应用的 schema.ts，这里同样支持。
  if (candidate.tables && typeof candidate.tables === "object") {
    const order = Object.keys(candidate.tables as Record<string, unknown>);
    const tables = new Map<string, TableInfo>();
    for (const [name, raw] of Object.entries(
      candidate.tables as Record<string, unknown>,
    )) {
      const definition = raw as {
        validator?: ValidatorLike;
        stagedValidator?: ValidatorLike;
        indexes?: Array<{
          indexDescriptor?: string;
          name?: string;
          fields: string[];
        }>;
      };
      const validator = definition.validator ?? definition.stagedValidator;
      const fields = readValidatorFields(validator);
      const indexes = new Map<string, IndexDefinition>();
      for (const index of definition.indexes ?? []) {
        const indexName = index.indexDescriptor ?? index.name;
        if (!indexName) continue;
        indexes.set(indexName, { name: indexName, fields: [...index.fields] });
      }
      tables.set(name, {
        name,
        fields,
        indexes: withSystemIndexes(indexes),
        ...(validator ? { validator } : {}),
      });
    }
    return { order, tables };
  }
  throw new Error(
    "Unsupported schema value; expected the return value of defineSchema()",
  );
}

/** 任意 Convex validator；内核与 CLI 只读取 kind / fields 等结构字段。 */
export type AnyValidator = ValidatorLike;

/**
 * 从 schema 定义或模块命名空间里读出 `SchemaInfo`。
 *
 * 支持 `undefined`、`defineSchema()` 的返回值、官方 schema 对象，以及
 * `import * as schema` 这种模块命名空间（取 `default` / `schema` 导出）。
 */
export function readSchema(value: unknown): SchemaInfo {
  const candidate = value as
    { default?: unknown; schema?: unknown; tables?: unknown } | undefined;
  if (
    candidate &&
    typeof candidate === "object" &&
    candidate.tables === undefined
  ) {
    if (candidate.default !== undefined) {
      return normalizeSchema(candidate.default);
    }
    if (candidate.schema !== undefined) {
      return normalizeSchema(candidate.schema);
    }
  }
  return normalizeSchema(value);
}

/** 读取表信息；未知表给出可读错误。 */
export function getTableInfo(schema: SchemaInfo, tableName: string): TableInfo {
  const table = schema.tables.get(tableName);
  if (!table) {
    const known = [...schema.tables.keys()];
    throw new Error(
      `Table "${tableName}" is not defined in the schema` +
        (known.length > 0 ? ` (known tables: ${known.join(", ")})` : ""),
    );
  }
  return table;
}
