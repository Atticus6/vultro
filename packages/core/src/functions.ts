import { asObjectValidator } from "convex/values";
import type { AnyValidator } from "./values.ts";

/**
 * ============================================================================
 * Convex 风格的函数构建器
 * ============================================================================
 *
 * 目标：让用户代码保持与 Convex 完全一致的写法：
 *
 * ```ts
 * import { mutation, query } from "./_generated/server";
 * import { v } from "convex/values";
 *
 * export const send = mutation({
 *   args: { body: v.string() },
 *   handler: async (ctx, args) => ctx.db.insert("messages", { body: args.body }),
 * });
 * ```
 *
 * 我们只复用 `convex/values` 的校验器（这是 Convex 官方客户端包，不是
 * `@concavejs/*`），函数描述、执行上下文和事务全部由本包实现。
 */

export type FunctionKind = "query" | "mutation" | "action" | "httpAction";

/** 用户函数接收的第一个参数（由运行时注入）。 */
export interface GenericCtx {
  [key: string]: unknown;
}

export interface FunctionDefinition<Ctx = GenericCtx, Args = Record<string, unknown>, Result = unknown> {
  args?: AnyValidator | Record<string, AnyValidator>;
  returns?: AnyValidator;
  handler: (ctx: Ctx, args: Args) => Result | Promise<Result>;
}

/** Convex 函数对象上附带的运行时元数据。 */
export interface AnyFunction {
  (ctx: unknown, args: unknown): unknown;
  /** 函数类型标记，供注册表识别。 */
  isQuery?: boolean;
  isMutation?: boolean;
  isAction?: boolean;
  isHttpAction?: boolean;
  /** 与 Convex `PublicHttpAction` 对齐，便于直接传给 `httpRouter.route`。 */
  isHttp?: boolean;
  isPublic?: boolean;
  isInternal?: boolean;
  /**
   * 与 Convex `FunctionReference` 对齐的“幻影字段”：
   * 运行时不使用，但让 `api.messages.send` 这类引用能直接传给官方
   * `ConvexHttpClient` / `ConvexClient` 的类型签名。
   */
  _type: FunctionKind;
  _visibility: "public" | "internal";
  _args: unknown;
  _returnType: unknown;
  _componentPath?: string;
  argsValidator?: AnyValidator;
  returnsValidator?: AnyValidator;
  handler: (ctx: never, args: never) => unknown;
  _handler: (ctx: never, args: never) => unknown;
  exportArgs: () => string;
  exportReturns: () => string;
}

/** 带类型的 Convex 函数引用。 */
export type ConvexFunctionRef<
  Type extends "query" | "mutation" | "action",
  Args = any,
  Result = any,
  Visibility extends "public" | "internal" = "public",
> = AnyFunction & {
  _type: Type;
  _visibility: Visibility;
  _args: Args;
  _returnType: Result;
  _componentPath: undefined;
};

/**
 * 统一的函数构建逻辑。
 *
 * @param kind       函数类型
 * @param visibility public：可被客户端调用；internal：只能被其他函数调用
 * @param definition 用户提供的 `{ args, returns, handler }`
 */
function defineFunction(
  kind: FunctionKind,
  visibility: "public" | "internal",
  definition:
    | FunctionDefinition<any, any, any>
    | ((ctx: any, args: any) => unknown),
): AnyFunction {
  if (typeof definition === "function") {
    definition = { handler: definition };
  }
  const argsValidator = asObjectValidator((definition.args ?? {}) as never) as unknown as AnyValidator;
  const returnsValidator = definition.returns as AnyValidator | undefined;

  const callable = ((ctx: unknown, args: unknown) =>
    definition.handler(ctx, args)) as AnyFunction;

  callable.isPublic = visibility === "public";
  callable.isInternal = visibility === "internal";
  callable._type = kind;
  callable._visibility = visibility;
  callable._args = undefined as never;
  callable._returnType = undefined as never;
  callable._componentPath = undefined;
  callable.argsValidator = argsValidator;
  callable.returnsValidator = returnsValidator;
  callable.handler = definition.handler as AnyFunction["handler"];
  callable._handler = definition.handler as AnyFunction["_handler"];

  // 与 Convex 一致：这些标记用于运行时识别函数类型。
  if (kind === "query") callable.isQuery = true;
  if (kind === "mutation") callable.isMutation = true;
  if (kind === "action") callable.isAction = true;
  if (kind === "httpAction") {
    callable.isHttpAction = true;
    callable.isHttp = true;
  }

  // 允许外部工具（例如未来的 codegen）读取参数/返回值校验器。
  callable.exportArgs = () => JSON.stringify(argsValidator);
  callable.exportReturns = () =>
    JSON.stringify(returnsValidator ?? null);

  return callable;
}

/** 定义公开 query。 */
export function query<Ctx = GenericCtx, Args = any, Result = any>(
  definition: FunctionDefinition<Ctx, Args, Result>,
): ConvexFunctionRef<"query", Args, Result> {
  return defineFunction("query", "public", definition as FunctionDefinition) as ConvexFunctionRef<
    "query",
    Args,
    Result
  >;
}

/** 定义内部 query，只能通过 `ctx.runQuery(internal.xxx, ...)` 调用。 */
export function internalQuery<Ctx = GenericCtx, Args = any, Result = any>(
  definition: FunctionDefinition<Ctx, Args, Result>,
): ConvexFunctionRef<"query", Args, Result, "internal"> {
  return defineFunction("query", "internal", definition as FunctionDefinition) as ConvexFunctionRef<
    "query",
    Args,
    Result,
    "internal"
  >;
}

/** 定义公开 mutation。 */
export function mutation<Ctx = GenericCtx, Args = any, Result = any>(
  definition: FunctionDefinition<Ctx, Args, Result>,
): ConvexFunctionRef<"mutation", Args, Result> {
  return defineFunction("mutation", "public", definition as FunctionDefinition) as ConvexFunctionRef<
    "mutation",
    Args,
    Result
  >;
}

/** 定义内部 mutation。 */
export function internalMutation<Ctx = GenericCtx, Args = any, Result = any>(
  definition: FunctionDefinition<Ctx, Args, Result>,
): ConvexFunctionRef<"mutation", Args, Result, "internal"> {
  return defineFunction("mutation", "internal", definition as FunctionDefinition) as ConvexFunctionRef<
    "mutation",
    Args,
    Result,
    "internal"
  >;
}

/** 定义公开 action。Action 可以执行任意副作用代码，并通过 ctx 调用 query/mutation。 */
export function action<Ctx = GenericCtx, Args = any, Result = any>(
  definition: FunctionDefinition<Ctx, Args, Result>,
): ConvexFunctionRef<"action", Args, Result> {
  return defineFunction("action", "public", definition as FunctionDefinition) as ConvexFunctionRef<
    "action",
    Args,
    Result
  >;
}

/** 定义内部 action。 */
export function internalAction<Ctx = GenericCtx, Args = any, Result = any>(
  definition: FunctionDefinition<Ctx, Args, Result>,
): ConvexFunctionRef<"action", Args, Result, "internal"> {
  return defineFunction("action", "internal", definition as FunctionDefinition) as ConvexFunctionRef<
    "action",
    Args,
    Result,
    "internal"
  >;
}

/**
 * HTTP action 的上下文。
 *
 * `convex/http.ts` 里的 handler 通过它调用 query / mutation / action、
 * 读取身份或使用 storage / scheduler（action 语义，独立事务）。
 */
export interface HttpActionCtx extends GenericCtx {
  runQuery: (reference: unknown, args?: Record<string, unknown>) => Promise<any>;
  runMutation: (reference: unknown, args?: Record<string, unknown>) => Promise<any>;
  runAction: (reference: unknown, args?: Record<string, unknown>) => Promise<any>;
  auth: { getUserIdentity: () => Promise<unknown> };
  storage: Record<string, (...args: any[]) => any>;
  scheduler: Record<string, (...args: any[]) => any>;
}

/**
 * HTTP action 构建器。
 *
 * 返回值带有 `isHttp: true`，可以直接传给官方 `httpRouter().route(...)`；
 * Runtime 的 `lookupHttpAction` 会执行它。
 */
export function httpAction<Ctx extends GenericCtx = HttpActionCtx>(
  handler: (ctx: Ctx, request: Request) => Response | Promise<Response>,
): AnyFunction & { isHttp: true } {
  return defineFunction("httpAction", "public", {
    handler: handler as never,
  }) as AnyFunction & { isHttp: true };
}
