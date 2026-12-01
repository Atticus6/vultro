/* eslint-disable */
/**
 * Data model 类型。
 *
 * 与标准 Convex 项目一致，从 `convex/schema.ts` 的 `defineSchema()` 推导
 * 每个表、索引、文档和 ID 的类型。这样 `ctx.db`、`api.*`、客户端调用
 * 都能拿到真实的类型，而不是 `any`。
 *
 * @module
 */

import type {
  DataModelFromSchemaDefinition,
  DocumentByName,
  TableNamesInDataModel,
  SystemTableNames,
} from "convex/server";
import type { GenericId } from "convex/values";
import type schema from "../schema.js";

/** 由 schema 推导出的 DataModel。 */
export type DataModel = DataModelFromSchemaDefinition<typeof schema>;

/** 所有业务表名。 */
export type TableNames = TableNamesInDataModel<DataModel>;

/** 某个表的文档类型（含 `_id` / `_creationTime`）。 */
export type Doc<TableName extends TableNames> = DocumentByName<DataModel, TableName>;

/** 某个表（或系统表）的 ID 类型。 */
export type Id<TableName extends TableNames | SystemTableNames> = GenericId<TableName>;
