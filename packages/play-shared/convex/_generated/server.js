/* eslint-disable */
/**
 * 此文件由 `vultro codegen` 生成，请勿手动修改。
 * 重新生成：bunx vultro codegen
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
 * 表定义与 schema 完全复用官方 convex/server 的类型和实现。
 * 本项目不依赖任何 @concavejs/* 包。
 */
export { defineSchema, defineTable } from "convex/server";

/**
 * 用户函数可读取的环境变量。
 *
 * Cloudflare Worker 的 env 绑定由平台注入；这里保留 process.env 兼容层，
 * 让本地 Bun 测试和 Worker 运行时都能读到同名变量。
 */
export const env =
  typeof process !== "undefined" && process.env ? process.env : {};
