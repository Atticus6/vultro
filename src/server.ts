/**
 * ============================================================================
 * `convex/_generated/server` 的兼容入口
 * ============================================================================
 *
 * 用户业务代码通常写：
 *
 * ```ts
 * import { query, mutation } from "./_generated/server";
 * ```
 *
 * 生成器（或手写）的 `_generated/server.ts` 只要 re-export 本文件即可，
 * 业务代码不需要感知底层实现。
 */

export {
  action,
  httpAction,
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type FunctionDefinition,
} from "./functions.ts";
export { defineSchema, defineTable } from "./schema.ts";
export type { HttpActionContext } from "./context.ts";
