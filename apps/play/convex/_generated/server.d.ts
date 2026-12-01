/* eslint-disable */
/**
 * 此文件由 `vultro codegen` 生成，请勿手动修改。
 * 重新生成：bunx vultro codegen
 */

import type {
  ActionBuilder,
  GenericActionCtx,
  GenericDatabaseReader,
  GenericDatabaseWriter,
  GenericMutationCtx,
  GenericQueryCtx,
  HttpActionBuilder,
  MutationBuilder,
  QueryBuilder,
} from "convex/server";
import type { DataModel } from "./dataModel.js";

/** 公开 query。 */
export declare const query: QueryBuilder<DataModel, "public">;

/** 内部 query，只能通过 ctx.runQuery(internal.xxx, ...) 调用。 */
export declare const internalQuery: QueryBuilder<DataModel, "internal">;

/** 公开 mutation。 */
export declare const mutation: MutationBuilder<DataModel, "public">;

/** 内部 mutation。 */
export declare const internalMutation: MutationBuilder<DataModel, "internal">;

/** 公开 action。 */
export declare const action: ActionBuilder<DataModel, "public">;

/** 内部 action。 */
export declare const internalAction: ActionBuilder<DataModel, "internal">;

/** HTTP action 构建器。 */
export declare const httpAction: HttpActionBuilder;

/** 表 / schema 定义。 */
export { defineSchema, defineTable } from "convex/server";

/** 运行时环境变量。 */
export declare const env: Record<string, string | undefined>;

/** 常用 ctx 类型别名。 */
export type QueryCtx = GenericQueryCtx<DataModel>;
export type MutationCtx = GenericMutationCtx<DataModel>;
export type ActionCtx = GenericActionCtx<DataModel>;
export type DatabaseReader = GenericDatabaseReader<DataModel>;
export type DatabaseWriter = GenericDatabaseWriter<DataModel>;
