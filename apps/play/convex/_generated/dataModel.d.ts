/* eslint-disable */
/**
 * 此文件由 `vultro codegen` 生成，请勿手动修改。
 * 重新生成：bunx vultro codegen
 */

/* vultro-codegen: inference-data-model */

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

/** 某个表的文档类型（含 _id / _creationTime）。 */
export type Doc<TableName extends TableNames> = DocumentByName<DataModel, TableName>;

/** 某个表（或系统表）的 ID 类型。 */
export type Id<TableName extends TableNames | SystemTableNames> = GenericId<TableName>;
