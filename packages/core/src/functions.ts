import { asObjectValidator } from "convex/values";
import type { AnyValidator } from "./values.ts";

/**
 * ============================================================================
 * Convex-style function builders
 * ============================================================================
 *
 * Goal: user code keeps exactly the same shape as Convex:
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
 * We only reuse the validators from `convex/values` (the official Convex client package,
 * not `@concavejs/*`); function descriptors, execution context and transactions are all
 * implemented here.
 */

export type FunctionKind = "query" | "mutation" | "action" | "httpAction";

/** The first argument a user function receives (injected by the runtime). */
export interface GenericCtx {
  [key: string]: unknown;
}

export interface FunctionDefinition<
  Ctx = GenericCtx,
  Args = Record<string, unknown>,
  Result = unknown,
> {
  args?: AnyValidator | Record<string, AnyValidator>;
  returns?: AnyValidator;
  handler: (ctx: Ctx, args: Args) => Result | Promise<Result>;
}

/** Runtime metadata attached to a Convex function object. */
export interface AnyFunction {
  (ctx: unknown, args: unknown): unknown;
  /** Function type marker used by the registry for identification. */
  isQuery?: boolean;
  isMutation?: boolean;
  isAction?: boolean;
  isHttpAction?: boolean;
  /** Matches Convex `PublicHttpAction`, so it can go straight into `httpRouter.route`. */
  isHttp?: boolean;
  isPublic?: boolean;
  isInternal?: boolean;
  /**
   * "Phantom fields" aligned with Convex `FunctionReference`: Not used at runtime, but
   * they let references like `api.messages.send` be passed directly to the official
   * `ConvexHttpClient` / `ConvexClient` type signatures.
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

/** Typed Convex function reference. */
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
 * Unified function-building logic.
 *
 * @param kind       Function kind
 * @param visibility public: callable by clients; internal: callable only by other functions
 * @param definition the user-supplied `{ args, returns, handler }`
 */
function defineFunction(
  kind: FunctionKind,
  visibility: "public" | "internal",
  definition: FunctionDefinition<any, any, any> | ((ctx: any, args: any) => unknown),
): AnyFunction {
  if (typeof definition === "function") {
    definition = { handler: definition };
  }
  const argsValidator = asObjectValidator(
    (definition.args ?? {}) as never,
  ) as unknown as AnyValidator;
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

  // Matches Convex: these markers let the runtime identify function types.
  if (kind === "query") callable.isQuery = true;
  if (kind === "mutation") callable.isMutation = true;
  if (kind === "action") callable.isAction = true;
  if (kind === "httpAction") {
    callable.isHttpAction = true;
    callable.isHttp = true;
  }

  // Allow external tools (e.g. future codegen) to read the argument/return validators.
  callable.exportArgs = () => JSON.stringify(argsValidator);
  callable.exportReturns = () => JSON.stringify(returnsValidator ?? null);

  return callable;
}

/** Defines a public query. */
export function query<Ctx = GenericCtx, Args = any, Result = any>(
  definition: FunctionDefinition<Ctx, Args, Result>,
): ConvexFunctionRef<"query", Args, Result> {
  return defineFunction(
    "query",
    "public",
    definition as FunctionDefinition,
  ) as ConvexFunctionRef<"query", Args, Result>;
}

/** Defines an internal query, callable only via `ctx.runQuery(internal.xxx, ...)`. */
export function internalQuery<Ctx = GenericCtx, Args = any, Result = any>(
  definition: FunctionDefinition<Ctx, Args, Result>,
): ConvexFunctionRef<"query", Args, Result, "internal"> {
  return defineFunction(
    "query",
    "internal",
    definition as FunctionDefinition,
  ) as ConvexFunctionRef<"query", Args, Result, "internal">;
}

/** Defines a public mutation. */
export function mutation<Ctx = GenericCtx, Args = any, Result = any>(
  definition: FunctionDefinition<Ctx, Args, Result>,
): ConvexFunctionRef<"mutation", Args, Result> {
  return defineFunction(
    "mutation",
    "public",
    definition as FunctionDefinition,
  ) as ConvexFunctionRef<"mutation", Args, Result>;
}

/** Defines an internal mutation. */
export function internalMutation<Ctx = GenericCtx, Args = any, Result = any>(
  definition: FunctionDefinition<Ctx, Args, Result>,
): ConvexFunctionRef<"mutation", Args, Result, "internal"> {
  return defineFunction(
    "mutation",
    "internal",
    definition as FunctionDefinition,
  ) as ConvexFunctionRef<"mutation", Args, Result, "internal">;
}

/** Defines a public action: arbitrary side effects, plus queries/mutations via ctx. */
export function action<Ctx = GenericCtx, Args = any, Result = any>(
  definition: FunctionDefinition<Ctx, Args, Result>,
): ConvexFunctionRef<"action", Args, Result> {
  return defineFunction(
    "action",
    "public",
    definition as FunctionDefinition,
  ) as ConvexFunctionRef<"action", Args, Result>;
}

/** Defines an internal action. */
export function internalAction<Ctx = GenericCtx, Args = any, Result = any>(
  definition: FunctionDefinition<Ctx, Args, Result>,
): ConvexFunctionRef<"action", Args, Result, "internal"> {
  return defineFunction(
    "action",
    "internal",
    definition as FunctionDefinition,
  ) as ConvexFunctionRef<"action", Args, Result, "internal">;
}

/**
 * Context for HTTP actions.
 *
 * Handlers in `convex/http.ts` use it to call queries / mutations / actions,
 * read identity, or use storage / scheduler (action semantics, isolated transaction).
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
 * HTTP action builder.
 *
 * The returned value has `isHttp: true` and can be passed directly to the official
 * `httpRouter().route(...)`. The runtime's `lookupHttpAction` will execute it.
 */
export function httpAction<Ctx extends GenericCtx = HttpActionCtx>(
  handler: (ctx: Ctx, request: Request) => Response | Promise<Response>,
): AnyFunction & { isHttp: true } {
  return defineFunction("httpAction", "public", {
    handler: handler as never,
  }) as AnyFunction & { isHttp: true };
}
