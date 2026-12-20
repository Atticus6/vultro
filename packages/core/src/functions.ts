/**
 * ============================================================================
 * 函数构建器（query / mutation / action）
 * ============================================================================
 *
 * 与官方 Convex 的 `convex/server` 对齐：
 *
 * ```ts
 * import { query } from "./_generated/server";
 *
 * export const list = query({
 *   args: {},
 *   handler: async (ctx, args) => ctx.db.query("messages").collect(),
 * });
 * ```
 *
 * 构建器只是把定义包一层并打上标记，真正的执行在 `engine.ts` 里；
 * 这里不做参数校验，也不关心运行平台。
 */

import type { FunctionReference } from "convex/server";
import { asObjectValidator } from "convex/values";

export type FunctionKind = "query" | "mutation" | "action" | "httpAction";

/** 函数定义对象；`_isConvexFunction` 用于在模块命名空间里识别导出。 */
export interface FunctionDefinition {
  _isConvexFunction: true;
  kind: FunctionKind;
  /** 是否只能被服务端调用（`internalQuery` 等）。 */
  internal: boolean;
  /** 参数 validator（object validator；运行时校验 + 生成 `api` 类型）。 */
  args?: unknown;
  /** 返回值 validator；运行时校验 + 生成带类型的 `api`。 */
  returns?: unknown;
  /**
   * 兼容 vultro CLI / 代码生成器的类型标记。
   *
   * CLI 通过 `_type` / `_visibility` 识别导出是哪种函数、是否 internal；
   * 官方 Convex 的构建器也带同名元数据。
   */
  _type: FunctionKind;
  /** `public` / `internal`；与 `internal` 字段保持一致。 */
  _visibility: "public" | "internal";
  /** 参数 validator 的元数据别名；`args` 本身已经归一化成 object。 */
  argsValidator?: unknown;
  /** 返回值 validator 的元数据别名；未声明 `returns` 时缺省。 */
  returnsValidator?: unknown;
  /** 业务处理函数。 */
  handler: (ctx: any, args: any) => unknown;
  /** HTTP action 标记：官方 `httpRouter.route()` 用它识别 handler。 */
  isHttp?: true;
}

/** 用户传入的定义结构。 */
export interface FunctionDefinitionInput {
  args?: unknown;
  handler: (ctx: any, args: any) => unknown;
  returns?: unknown;
}

function defineFunction(
  kind: FunctionKind,
  internal: boolean,
  input: FunctionDefinitionInput,
): FunctionDefinition {
  if (typeof input?.handler !== "function") {
    throw new Error(
      `${kind}() requires a handler function; got ${typeof input?.handler}`,
    );
  }
  // 统一归一化成 object validator：`args: { text: v.string() }` 的写法
  // 在官方 Convex 里也会被包成 `v.object(...)`，这样运行时校验和类型
  // 生成都只需要处理一种形状。没有声明 args 时官方不校验参数（v.any()），
  // 这里保留 undefined，避免把额外参数误判为错误。
  const argsValidator =
    input.args === undefined
      ? undefined
      : asObjectValidator(input.args as never);
  const returnsValidator =
    input.returns === undefined
      ? undefined
      : asObjectValidator(input.returns as never);
  return {
    _isConvexFunction: true,
    kind,
    internal,
    ...(argsValidator ? { args: argsValidator, argsValidator } : {}),
    ...(returnsValidator
      ? { returns: returnsValidator, returnsValidator }
      : {}),
    _type: kind,
    _visibility: internal ? "internal" : "public",
    handler: input.handler,
  };
}

/** 判断一个导出是否是函数定义。 */
export function isFunctionDefinition(
  value: unknown,
): value is FunctionDefinition {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { _isConvexFunction?: boolean })._isConvexFunction === true
  );
}

/** `Symbol.for("functionName")`：官方 Convex 客户端 / 服务端读取函数路径的符号。 */
const FUNCTION_NAME = Symbol.for("functionName");

/**
 * 创建一个函数引用。
 *
 * 返回官方 `FunctionReference` 形状的对象，因此可以直接传给 `ctx.runQuery` /
 * `ctx.runMutation`（它们的入参类型是官方 `FunctionReference`）。运行时同时带上
 * - `Symbol.for("functionName")`：官方 Convex 客户端 / 组件读取路径；
 * - `__convexFunctionPath`：本内核内部使用的字符串路径。
 */
export function makeFunctionReference<
  Type extends "query" | "mutation" | "action" = any,
  Args extends Record<string, unknown> = Record<string, unknown>,
  Ret = any,
>(path: string): FunctionReference<Type, "public", Args, Ret> {
  return {
    __convexFunctionPath: path,
    [FUNCTION_NAME]: path,
  } as unknown as FunctionReference<Type, "public", Args, Ret>;
}

/** 只读查询：可以读数据库，不能写。 */
export function query(input: FunctionDefinitionInput): FunctionDefinition {
  return defineFunction("query", false, input);
}

/** 事务写操作：读 + 写，成功提交后广播版本。 */
export function mutation(input: FunctionDefinitionInput): FunctionDefinition {
  return defineFunction("mutation", false, input);
}

/** 副作用操作：不参与事务，可以调用 fetch / runQuery / runMutation。 */
export function action(input: FunctionDefinitionInput): FunctionDefinition {
  return defineFunction("action", false, input);
}

/** 内部查询：只能由服务端（action / mutation）调用，客户端不可见。 */
export function internalQuery(
  input: FunctionDefinitionInput,
): FunctionDefinition {
  return defineFunction("query", true, input);
}

/** 内部 mutation：只能由服务端调用。 */
export function internalMutation(
  input: FunctionDefinitionInput,
): FunctionDefinition {
  return defineFunction("mutation", true, input);
}

/** 内部 action：只能由服务端调用。 */
export function internalAction(
  input: FunctionDefinitionInput,
): FunctionDefinition {
  return defineFunction("action", true, input);
}

/**
 * HTTP action：写在 `convex/http.ts` 里，由 `httpRouter().route(...)` 注册，
 * 直接接收标准 `Request` 并返回 `Response`。
 *
 * 与普通函数的区别：
 * - 不参与 query / mutation / action 的注册表（不会出现在 `api` 里）；
 * - 上下文按 action 语义提供（`runQuery` / `runMutation` / `runAction` 等）；
 * - 通过 `/_http<path>` 暴露，避免和前端页面路由冲突。
 */
export function httpAction(
  handler: (ctx: any, request: Request) => Response | Promise<Response>,
): FunctionDefinition & { isHttp: true } {
  if (typeof handler !== "function") {
    throw new Error("httpAction() requires a handler function");
  }
  return {
    ...defineFunction("httpAction", false, { handler }),
    isHttp: true,
  };
}
