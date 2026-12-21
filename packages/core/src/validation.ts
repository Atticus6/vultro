/**
 * ============================================================================
 * 运行时 validator 校验
 * ============================================================================
 *
 * 官方 Convex 在服务端执行函数前会用 `args` validator 校验参数，执行后会用
 * `returns` validator 校验返回值；错误以 `ArgumentValidationError` /
 * `ReturnsValidationError` 的形式返回给客户端。flat 之前只做类型生成、
 * 不做运行时校验，参数类型错了要到 handler 里才会以奇怪的错误炸开。
 *
 * 这里补上这部分语义：
 *
 * - 参数在 `Engine.runQuery / runMutation / runAction` 里统一校验；
 * - 返回值在 handler 返回后校验（`undefined` 按 Convex 语义视为 `null`）；
 * - 未知的 validator kind 直接放行，保证将来 Convex 新增类型时旧运行时不会
 *   因为不认识而拒绝合法数据。
 *
 * 不使用官方 `convex/values` 的 `validate` 实现：它依赖服务端 syscall，
 * 这里需要一个纯函数版本，同时也方便在测试 / 浏览器环境复用。
 */

import { CommitTsPlaceholder } from "convex/values";
import type { ValidatorLike } from "./schema.ts";

/** 校验失败；与官方一致的错误名前缀让客户端能识别。 */
export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

/** 参数错误（对应官方 `ArgumentValidationError`）。 */
export class ArgumentValidationError extends ValidationError {
  constructor(message: string) {
    super(`ArgumentValidationError: ${message}`);
    this.name = "ArgumentValidationError";
  }
}

/** 返回值错误（对应官方 `ReturnsValidationError`）。 */
export class ReturnsValidationError extends ValidationError {
  constructor(message: string) {
    super(`ReturnsValidationError: ${message}`);
    this.name = "ReturnsValidationError";
  }
}

/**
 * 校验参数对象。
 *
 * `definition.args` 在构建器里已经用 `asObjectValidator` 归一化成 object
 * validator；这里只负责比较值。
 */
export function validateArgs(
  validator: ValidatorLike | undefined,
  args: Record<string, unknown>,
): void {
  if (!validator) return;
  try {
    validateValue(validator, args, "args");
  } catch (error) {
    throw new ArgumentValidationError(messageOf(error));
  }
}

/**
 * 校验返回值。
 *
 * Convex 把 `undefined` 当成 `null` 传输，因此先归一化再校验。
 * 没有声明 `returns` 时不校验。
 */
export function validateReturns(
  validator: ValidatorLike | undefined,
  value: unknown,
): void {
  if (!validator) return;
  try {
    validateValue(
      validator,
      value === undefined ? null : value,
      "return value",
    );
  } catch (error) {
    throw new ReturnsValidationError(messageOf(error));
  }
}

/** 递归校验一个值；失败抛出带路径的普通 Error（由外层包装错误名）。 */
export function validateValue(
  validator: ValidatorLike | undefined,
  value: unknown,
  path = "value",
): void {
  if (!validator) return;

  // `v.optional()` 不是独立 kind：它把 `isOptional` 标在内部 validator 上，
  // 所以必须先处理 `undefined`。
  if (value === undefined) {
    if (validator.isOptional === "optional") return;
    fail(path, `missing required value (expected ${describe(validator)})`);
  }

  switch (validator.kind) {
    case "any":
      return;
    case "null":
      if (value !== null) fail(path, `expected null, got ${typeName(value)}`);
      return;
    case "boolean":
      if (typeof value !== "boolean") {
        fail(path, `expected boolean, got ${typeName(value)}`);
      }
      return;
    case "float64":
    case "number":
      if (typeof value !== "number") {
        fail(path, `expected number, got ${typeName(value)}`);
      }
      return;
    case "int64":
      // flat 的 TS 类型把 int64 映射成 number；同时兼容 bigint，
      // 避免官方客户端（bigint）和本地调用（number）二选一。
      if (typeof value !== "bigint" && typeof value !== "number") {
        fail(path, `expected int64, got ${typeName(value)}`);
      }
      return;
    case "string":
      if (typeof value !== "string") {
        fail(path, `expected string, got ${typeName(value)}`);
      }
      return;
    case "bytes":
      if (!(value instanceof ArrayBuffer)) {
        fail(path, `expected ArrayBuffer (bytes), got ${typeName(value)}`);
      }
      return;
    case "commitTs":
      if (typeof value !== "bigint" && !(value instanceof CommitTsPlaceholder))
        fail(path, "expected commit timestamp");
      return;
    case "id":
      if (typeof value !== "string") {
        fail(path, `expected id string, got ${typeName(value)}`);
      }
      return;
    case "literal": {
      // 官方 `convex/values` 用 `value`，旧代码 / fixture 里也有 `literalValue`。
      const expected =
        (validator as { value?: unknown }).value ?? validator.literalValue;
      if (!Object.is(value, expected)) {
        fail(path, `expected ${String(expected)}, got ${String(value)}`);
      }
      return;
    }
    case "array": {
      if (!Array.isArray(value)) {
        fail(path, `expected array, got ${typeName(value)}`);
      }
      value.forEach((item, index) =>
        validateValue(validator.element, item, `${path}[${index}]`),
      );
      return;
    }
    case "object": {
      if (!isPlainObject(value)) {
        fail(path, `expected object, got ${typeName(value)}`);
      }
      const fields = validator.fields ?? {};
      // 与 Convex 一致：多传未声明的字段视为错误。
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(fields, key)) {
          fail(path, `unexpected field \`${key}\``);
        }
      }
      for (const [key, field] of Object.entries(fields)) {
        validateValue(field, value[key], `${path}.${key}`);
      }
      return;
    }
    case "record": {
      if (!isPlainObject(value)) {
        fail(path, `expected record object, got ${typeName(value)}`);
      }
      for (const [key, item] of Object.entries(value)) {
        validateValue(
          validator.key,
          key,
          `${path}[key ${JSON.stringify(key)}]`,
        );
        validateValue(validator.value, item, `${path}.${key}`);
      }
      return;
    }
    case "union": {
      const members = validator.members ?? [];
      let lastError: unknown;
      for (const member of members) {
        try {
          validateValue(member, value, path);
          return;
        } catch (error) {
          lastError = error;
        }
      }
      if (lastError instanceof Error) {
        fail(
          path,
          `value did not match any union member (${lastError.message})`,
        );
      }
      fail(path, "value did not match any union member");
    }
    // `function` / `commitTs` 等内核暂不处理的类型直接放行。
    default:
      return;
  }
}

function fail(path: string, message: string): never {
  throw new Error(`${path}: ${message}`);
}

function describe(validator: ValidatorLike): string {
  if (validator.kind === "id") return `id<${validator.tableName ?? "unknown"}>`;
  return validator.kind ?? "unknown";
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

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
