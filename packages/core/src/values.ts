/**
 * ============================================================================
 * Convex 值工具
 * ============================================================================
 *
 * 线格式（wire format）直接复用官方 `convex/values`：
 * - `convexToJson` / `jsonToConvex`：客户端与服务端之间的编码 / 解码；
 * - `compareValues`：与官方一致的排序语义（字符串 / 数字 / 布尔等）；
 * - `ConvexError`：业务错误类型，客户端会还原 errorData。
 *
 * 这里再补一个错误序列化工具，统一 HTTP 与 WebSocket 两种返回形态。
 */

export { ConvexError } from "convex/values";
// 带 `.meta()` 元数据扩展的 `v`（见 schema-values.ts）。
export { v } from "./schema-values.ts";

import {
  compareValues as compareValuesRaw,
  ConvexError,
  convexToJson as convexToJsonRaw,
  jsonToConvex as jsonToConvexRaw,
} from "convex/values";

/** 编码为 Convex 线格式（可直接 JSON.stringify）。 */
export function convexToJson(value: unknown): unknown {
  return convexToJsonRaw(value as never);
}

/** 从 Convex 线格式解码。 */
export function jsonToConvex(value: unknown): unknown {
  return jsonToConvexRaw(value as never);
}

/** 使用官方排序语义比较两个值。 */
export function compareValues(a: unknown, b: unknown): number {
  return compareValuesRaw(a as never, b as never);
}

/** 错误序列化结果；`errorData` 只在 `ConvexError` 上出现。 */
export interface SerializedError {
  errorMessage: string;
  errorData?: unknown;
}

/**
 * 把任意异常转成 Convex 协议需要的形状。
 *
 * - `ConvexError`：`errorMessage` 是可读文本，`errorData` 用线格式编码，
 *   客户端据此还原成 `ConvexError`；
 * - 普通异常：只保留 message。
 */
export function serializeError(error: unknown): SerializedError {
  if (error instanceof ConvexError) {
    // ConvexError 的泛型参数要求是 Value；这里只读取 data，不参与类型运算。
    const data = (error as unknown as { data: unknown }).data;
    return {
      errorMessage:
        typeof data === "string" ? data : error.message || "ConvexError",
      errorData: convexToJson(data),
    };
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : String(error);
  return { errorMessage: message };
}
