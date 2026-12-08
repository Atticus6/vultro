/**
 * Convex value utilities.
 *
 * The runtime reuses the official `convex` package (note: the official Convex client
 * package, not `@concavejs/*`) for:
 * - wire-format encoding / decoding (`convexToJson` / `jsonToConvex`);
 * - Convex value ordering (`compareValues`);
 * - standard error types (`ConvexError`);
 * - `v.*` validator builders.
 *
 * This file adds two things:
 * 1. Validate args / documents with a validator walker that does not depend on Convex's
 *    server implementation;
 * 2. Convert errors into the shapes required by the Convex HTTP / WebSocket protocols.
 */
export { ConvexError, v } from "convex/values";

import {
  compareValues as compareValuesRaw,
  convexToJson as convexToJsonRaw,
  jsonToConvex as jsonToConvexRaw,
} from "convex/values";
import { decodeDocumentId } from "./id-codec.ts";

/**
 * Official Convex types narrow arguments to `Value`, but the runtime's internal
 * document/arg types are the broader `unknown`. This provides looser-typed wrappers to
 * avoid casts at every call site; the actual encoding logic fully reuses `convex/values`.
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

/** Structural validator type: declares only the fields the runtime actually reads. */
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
 * Validation context.
 *
 * `v.id("messages")` only tells the validator the table name; the validator itself does
 * not know the table number; passing a `tableNumber` resolver is required to verify an ID
 * truly belongs to the target table, preventing a `users` ID from passing validation for
 * a `v.id("messages")` argument.
 */
export interface ValidationContext {
  tableNumber?: (tableName: string) => number | undefined;
}

/** Thrown on argument validation failure; the message carries the offending field path. */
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
 * Validate a decoded JS value according to Convex validator semantics.
 *
 * Covers all validator kinds Convex currently supports:
 * `any/null/boolean/float64/int64/string/bytes/id/literal/array/object/
 *  record/union/function/commitTs`.
 *
 * Unknown kinds use a "pass-through" policy: future Convex validators should not cause
 * old runtimes to crash outright; real type safety is provided client-side by the
 * official `convex/values`.
 */
export function validateValue(
  validator: AnyValidator | undefined,
  value: unknown,
  path = "value",
  context?: ValidationContext,
): void {
  if (!validator) return;

  // In Convex, `v.optional(...)` does not wrap the kind; it sets
  // `isOptional` to "optional", so all kinds must handle missing values first.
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
      // Convex rejects undeclared fields; match that behavior here.
      // Use hasOwnProperty instead of `in` so prototype-chain fields like `toString`
      // are not mistaken for declared fields.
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
 * Validate a document's user fields.
 *
 * `_id` / `_creationTime` are database-managed system fields and are not part of schema
 * validation.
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

/** Match Convex: when a user function returns `undefined`, transmit it as `null`. */
export function normalizeResult(value: unknown): unknown {
  return value === undefined ? null : value;
}

/** Encode a result into Convex wire format. */
export function encode(value: unknown): unknown {
  return convexToJson(normalizeResult(value));
}

/** Decode from Convex wire format. */
export function decode(value: unknown): unknown {
  return jsonToConvex(value);
}

/**
 * Convert errors into the `{ errorMessage, errorData }` required by the Convex HTTP /
 * WebSocket protocols.
 *
 * A `ConvexError` explicitly thrown by user code carries structured data; a plain Error
 * keeps only its message. This matches the official `ConvexHttpClient`'s
 * `forwardErrorData` behavior.
 */
export function serializeError(error: unknown): {
  errorMessage: string;
  errorData?: unknown;
} {
  // Use a Symbol check instead of `instanceof`: user code, runtime, and tests may
  // each bundle their own copy of convex/values; Symbol.for is stable across copies.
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
 * Compare two values using Convex ordering; fall back to string comparison on failure.
 *
 * Query index ordering and range conditions rely on this function, keeping null / boolean
 * / number / string / bytes / array / object ordering consistent with Convex.
 */
export function compareValuesSafe(a: unknown, b: unknown): number {
  try {
    return compareValues(a, b);
  } catch {
    return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
  }
}
