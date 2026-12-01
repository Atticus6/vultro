/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * `fullApi` 会把每个模块的 RegisteredQuery / RegisteredMutation /
 * RegisteredAction 转换成 Convex 的 `FunctionReference`，因此：
 * - `api.messages.list` 可以传给官方 `ConvexHttpClient` / `ConvexClient`；
 * - `internal.e2e.secret` 只能用于内部调用；
 * - 参数和返回类型来自 schema + validator。
 *
 * @module
 */

import type { ApiFromModules, FilterApi, FunctionReference } from "convex/server";
import type * as e2e from "../e2e.js";
import type * as messages from "../messages.js";
import type * as todos from "../todos.js";

declare const fullApi: ApiFromModules<{
  messages: typeof messages;
  e2e: typeof e2e;
  todos: typeof todos;
}>;

/** 公开函数引用。 */
export declare const api: FilterApi<typeof fullApi, FunctionReference<any, "public">>;

/** 内部函数引用。 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
