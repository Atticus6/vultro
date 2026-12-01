/* eslint-disable */
/**
 * Generated utilities for implementing server-side Convex query and mutation functions.
 *
 * 本项目的 Convex 兼容运行时是 @vultro/core；函数签名保持与 Convex 一致。
 * 为了不引入 concave 的代码生成器，这里用宽松的泛型声明，让用户代码
 * 可以像普通 Convex 项目一样编写。
 *
 * @module
 */

import type { AnyFunction, ConvexFunctionRef } from "@vultro/core";

/** function 定义：args / returns 使用 convex/values 的校验器。 */
export interface FunctionDefinition<Ctx = any, Args = any, Result = any> {
  args?: any;
  returns?: any;
  handler: (ctx: Ctx, args: Args) => Result | Promise<Result>;
}

export declare function query<Ctx = any, Args = any, Result = any>(
  definition: FunctionDefinition<Ctx, Args, Result>,
): ConvexFunctionRef<"query", Args, Result>;

export declare function internalQuery<Ctx = any, Args = any, Result = any>(
  definition: FunctionDefinition<Ctx, Args, Result>,
): ConvexFunctionRef<"query", Args, Result, "internal">;

export declare function mutation<Ctx = any, Args = any, Result = any>(
  definition: FunctionDefinition<Ctx, Args, Result>,
): ConvexFunctionRef<"mutation", Args, Result>;

export declare function internalMutation<Ctx = any, Args = any, Result = any>(
  definition: FunctionDefinition<Ctx, Args, Result>,
): ConvexFunctionRef<"mutation", Args, Result, "internal">;

export declare function action<Ctx = any, Args = any, Result = any>(
  definition: FunctionDefinition<Ctx, Args, Result>,
): ConvexFunctionRef<"action", Args, Result>;

export declare function internalAction<Ctx = any, Args = any, Result = any>(
  definition: FunctionDefinition<Ctx, Args, Result>,
): ConvexFunctionRef<"action", Args, Result, "internal">;

export declare function httpAction(
  handler: (ctx: any, request: Request) => Response | Promise<Response>,
): AnyFunction;

/** 表 / schema 定义直接复用官方 convex 包的类型。 */
export { defineSchema, defineTable } from "convex/server";

/** 运行时环境变量。 */
export declare const env: Record<string, string | undefined>;

/** 上下文类型别名，方便用户在 helper 函数中标注类型。 */
export type QueryCtx = any;
export type MutationCtx = any;
export type ActionCtx = any;
export type DatabaseReader = any;
export type DatabaseWriter = any;
