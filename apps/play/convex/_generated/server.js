/* eslint-disable */
/**
 * Generated utilities for implementing server-side Convex query and mutation functions.
 *
 * 本文件原本由 concave 代码生成器生成；当前项目使用 @vultro/core 作为
 * Convex 兼容运行时，因此这里改为从 @vultro/core 导出函数构建器。
 * 用户函数的写法与 Convex 完全一致。
 *
 * @module
 */

import {
  action,
  httpAction,
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
} from "@vultro/core";

export {
  action,
  httpAction,
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
};

/**
 * 定义一个表 / schema。
 * 类型与实现直接复用官方 convex 包（不是 @concavejs/*）。
 */
export { defineTable, defineSchema } from "convex/server";

/**
 * 类型安全的运行时环境变量。
 * 实际环境变量来自 Worker 的 env 绑定。
 */
export const env =
  typeof process !== "undefined" && process.env ? process.env : {};
