/**
 * Convex 值工具。
 *
 * 运行时复用官方 `convex` 包（注意：是 Convex 官方客户端包，不是
 * `@concavejs/*`）完成：
 * - 线格式编码 / 解码（`convexToJson` / `jsonToConvex`）；
 * - Convex 值排序（`compareValues`）；
 * - 标准错误类型（`ConvexError`）；
 * - `v.*` 校验器构建器。
 *
 * 本文件额外补充两件事：
 * 1. 用一个不依赖 Convex 服务端实现的校验器遍历器校验参数 / 文档；
 * 2. 把错误转换成 Convex HTTP / WebSocket 协议需要的形状。
 */
export { ConvexError, v } from "convex/values";

import {
  compareValues as compareValuesRaw,
  convexToJson as convexToJsonRaw,
  jsonToConvex as jsonToConvexRaw,
} from "convex/values";
import { decodeDocumentId } from "./id-codec.ts";

/**
 * Convex 官方类型把参数收窄为 `Value`，但运行时内部的文档/参数类型是
 * 更宽泛的 `unknown`。这里提供类型更宽松的包装，避免在每个调用点写 cast；
 * 实际编码逻辑完全复用 `convex/values`。
 */
export function convexToJson(value: unknown): any {
  return convexToJsonRaw(value as never);
}

export function jsonToConvex(value: unknown): any {
  return jsonToConvexRaw(value as never);
}

export function compareValues(a: unknown, b: unknown): number {
  return compareValuesRaw(a as never, b as never);
}

/** 校验器的结构类型：只声明运行时真正会读取的字段。 */
export type AnyValidator = {
  kind: string;
  isOptional?: "required" | "optional";
  isConvexValidator?: true;
  fields?: Record<string, AnyValidator>;
  element?: AnyValidator;
  key?: AnyValidator;
  value?: AnyValidator;
  members?: AnyValidator[];
  tableName?: string;
  literalValue?: unknown;
};

export function isValidator(value: unknown): value is AnyValidator {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { isConvexValidator?: boolean }).isConvexValidator === true
  );
}

/**
 * 校验上下文。
 *
 * `v.id("messages")` 只告诉校验器表名，校验器本身并不知道表号；
 * 传入 `tableNumber` 解析函数后，才能验证 ID 确实属于目标表，
 * 避免把 `users` 的 ID 传给 `v.id("messages")` 参数却仍然通过校验。
 */
export interface ValidationContext {
  tableNumber?: (tableName: string) => number | undefined;
}

/** 参数校验失败时抛出的错误，消息中带有具体字段路径。 */
export class ValidationError extends Error {
  constructor(
    message: string,
    public readonly path: string,
  ) {
    super(message);
    this.name = "ValidationError";
  }
}

function fail(path: string, message: string): never {
  throw new ValidationError(`Argument validation failed at ${path}: ${message}`, path);
}

function describeValidator(validator: AnyValidator): string {
  if (validator.kind === "literal") {
    return `literal ${String((validator as { value?: unknown }).value)}`;
  }
  if (validator.kind === "id") return `id<${validator.tableName ?? "unknown"}>`;
  return validator.kind;
}

/**
 * 按 Convex validator 的语义校验一个已解码的 JS 值。
 *
 * 覆盖 Convex 目前支持的全部 validator kind：
 * `any/null/boolean/float64/int64/string/bytes/id/literal/array/object/
 *  record/union/function/commitTs`。
 *
 * 未知 kind 采取“放行”策略：Convex 未来新增的校验器不应该让旧运行时
 * 直接崩溃，真正的类型安全由官方 `convex/values` 在客户端侧保证。
 */
export function validateValue(
  validator: AnyValidator | undefined,
  value: unknown,
  path = "value",
  context?: ValidationContext,
): void {
  if (!validator) return;

  // `v.optional(...)` 在 Convex 里不是在 kind 上包一层，而是把
  // `isOptional` 设为 "optional"，因此所有 kind 都要先处理缺省值。
  if (value === undefined) {
    if (validator.isOptional === "optional") return;
    fail(path, `missing required value (expected ${describeValidator(validator)})`);
  }

  switch (validator.kind) {
    case "any":
      return;
    case "null":
      if (value !== null) fail(path, `expected null, got ${typeName(value)}`);
      return;
    case "boolean":
      if (typeof value !== "boolean")
        fail(path, `expected boolean, got ${typeName(value)}`);
      return;
    case "float64":
    case "number":
      if (typeof value !== "number")
        fail(path, `expected number, got ${typeName(value)}`);
      return;
    case "int64":
      if (typeof value !== "bigint")
        fail(path, `expected int64 (bigint), got ${typeName(value)}`);
      return;
    case "string":
      if (typeof value !== "string")
        fail(path, `expected string, got ${typeName(value)}`);
      return;
    case "bytes":
      if (!(value instanceof ArrayBuffer)) {
        fail(path, `expected ArrayBuffer (bytes), got ${typeName(value)}`);
      }
      return;
    case "commitTs":
      return;
    case "id": {
      if (typeof value !== "string")
        fail(path, `expected id string, got ${typeName(value)}`);
      const expectedTable = validator.tableName;
      const expectedNumber = expectedTable
        ? context?.tableNumber?.(expectedTable)
        : undefined;
      if (expectedNumber !== undefined) {
        try {
          const decoded = decodeDocumentId(value);
          if (decoded.tableNumber !== expectedNumber) {
            fail(path, `expected id<${expectedTable}>, got an ID from another table`);
          }
        } catch (error) {
          if (error instanceof ValidationError) throw error;
          fail(path, `expected id<${expectedTable}>, got an invalid document ID`);
        }
      }
      return;
    }
    case "literal": {
      const expected = (validator as { value?: unknown }).value;
      if (!Object.is(value, expected)) {
        fail(path, `expected ${String(expected)}, got ${String(value)}`);
      }
      return;
    }
    case "array": {
      if (!Array.isArray(value)) fail(path, `expected array, got ${typeName(value)}`);
      const element = validator.element;
      value.forEach((item, index) =>
        validateValue(element, item, `${path}[${index}]`, context),
      );
      return;
    }
    case "object": {
      if (!isPlainObject(value)) fail(path, `expected object, got ${typeName(value)}`);
      const fields = validator.fields ?? {};
      // Convex 会拒绝未声明的字段，这里保持一致。
      // 使用 hasOwnProperty 而不是 `in`，避免 `toString` 之类的原型链字段
      // 被误认为已声明字段。
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(fields, key)) {
          fail(path, `unexpected field \`${key}\``);
        }
      }
      for (const [key, fieldValidator] of Object.entries(fields)) {
        validateValue(fieldValidator, value[key], `${path}.${key}`, context);
      }
      return;
    }
    case "record": {
      if (!isPlainObject(value))
        fail(path, `expected record object, got ${typeName(value)}`);
      for (const [key, item] of Object.entries(value)) {
        validateValue(validator.key, key, `${path}[key ${JSON.stringify(key)}]`, context);
        validateValue(validator.value, item, `${path}.${key}`, context);
      }
      return;
    }
    case "union": {
      const members = validator.members ?? [];
      let lastError: unknown;
      for (const member of members) {
        try {
          validateValue(member, value, path, context);
          return;
        } catch (error) {
          lastError = error;
        }
      }
      if (lastError instanceof Error) {
        fail(path, `value did not match any union member (${lastError.message})`);
      }
      fail(path, "value did not match any union member");
    }
    case "function":
      return;
    default:
      return;
  }
}

function typeName(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (value instanceof ArrayBuffer) return "bytes";
  return typeof value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * 校验文档的用户字段。
 *
 * `_id` / `_creationTime` 是数据库管理的系统字段，不参与 schema 校验。
 */
export function validateDocument(
  validator: AnyValidator | undefined,
  document: Record<string, unknown>,
  tableName: string,
  context?: ValidationContext,
): void {
  if (!validator) return;
  const {
    _id: _ignoredId,
    _creationTime: _ignoredCreationTime,
    ...userFields
  } = document;
  validateValue(validator, userFields, `${tableName} document`, context);
}

/** 与 Convex 一致：用户函数返回 `undefined` 时按 `null` 传输。 */
export function normalizeResult(value: unknown): unknown {
  return value === undefined ? null : value;
}

/** 把结果编码成 Convex 线格式。 */
export function encode(value: unknown): unknown {
  return convexToJson(normalizeResult(value));
}

/** 从 Convex 线格式解码。 */
export function decode(value: unknown): unknown {
  return jsonToConvex(value);
}

/**
 * 把错误转换成 Convex HTTP / WebSocket 协议需要的 `{ errorMessage, errorData }`。
 *
 * 用户显式抛出的 `ConvexError` 会携带结构化 data；普通 Error 只保留消息。
 * 这与官方 `ConvexHttpClient` 的 `forwardErrorData` 行为一致。
 */
export function serializeError(error: unknown): {
  errorMessage: string;
  errorData?: unknown;
} {
  // 使用 Symbol 判断而不是 `instanceof`：用户代码、运行时和测试可能
  // 各自打包了一份 convex/values，Symbol.for 是跨副本稳定的。
  const isConvexError =
    typeof error === "object" &&
    error !== null &&
    Symbol.for("ConvexError") in (error as object);
  if (isConvexError) {
    const convexError = error as { message?: string; data?: unknown };
    const data = convexError.data;
    return {
      errorMessage: convexError.message ?? "ConvexError",
      errorData: convexToJson(data === undefined ? null : data),
    };
  }
  if (error instanceof Error) {
    return { errorMessage: error.message };
  }
  return { errorMessage: String(error) };
}

/**
 * 使用 Convex 的排序规则比较两个值；比较失败时退化为字符串比较。
 *
 * 查询索引排序、范围条件都依赖这个函数，保证 null / boolean / number /
 * string / bytes / array / object 的顺序与 Convex 一致。
 */
export function compareValuesSafe(a: unknown, b: unknown): number {
  try {
    return compareValues(a, b);
  } catch {
    return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
  }
}
