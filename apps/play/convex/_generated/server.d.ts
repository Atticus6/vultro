/* eslint-disable */
/**
 * Generated utilities for implementing server-side Convex query and mutation functions.
 *
 * 运行时实现来自 `@vultro/core` 的 `server.js`；这里的 `.d.ts` 直接复用
 * 官方 `convex/server` 的 builder / ctx 类型，让 `handler` 里的 `ctx`、`args`
 * 和返回值都能从 schema + validator 正确推导，而不是 `any`。
 *
 * @module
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

/** 内部 query，只能通过 `ctx.runQuery(internal.xxx, ...)` 调用。 */
export declare const internalQuery: QueryBuilder<DataModel, "internal">;

/** 公开 mutation。 */
export declare const mutation: MutationBuilder<DataModel, "public">;

/** 内部 mutation。 */
export declare const internalMutation: MutationBuilder<DataModel, "internal">;

/** 公开 action。 */
export declare const action: ActionBuilder<DataModel, "public">;

/** 内部 action。 */
export declare const internalAction: ActionBuilder<DataModel, "internal">;

/** HTTP action 构建器（当前运行时尚未实现路由层）。 */
export declare const httpAction: HttpActionBuilder;

/** 表 / schema 定义直接复用官方 convex 包。 */
export { defineSchema, defineTable } from "convex/server";

/** 运行时环境变量。 */
export declare const env: Record<string, string | undefined>;

/** 上下文类型别名，方便用户在 helper 函数中标注类型。 */
export type QueryCtx = GenericQueryCtx<DataModel>;
export type MutationCtx = GenericMutationCtx<DataModel>;
export type ActionCtx = GenericActionCtx<DataModel>;
export type DatabaseReader = GenericDatabaseReader<DataModel>;
export type DatabaseWriter = GenericDatabaseWriter<DataModel>;
