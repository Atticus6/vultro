/**
 * ============================================================================
 * Validator 元数据扩展（`v.string().meta({ title, description })`）
 * ============================================================================
 *
 * Convex 官方 validator 没有字段标题 / 描述。这里不修改 `convex/values` 包，
 * 而是用 Proxy 包一层 `v.*` 工厂：返回的 validator 上挂一个不可枚举的
 * `meta({ title, description? })`，元数据存在 WeakMap 里，由 `validatorMeta()`
 * 读取（dashboard 的 SchemaJson 用它渲染字段说明）。
 *
 * 不直接改 `v.string()` 原型的原因：官方包没有导出 BaseValidator，原型补丁
 * 也无法在类型层声明。Proxy 包装能同时满足：
 * - 运行时仍是官方 validator 实例，codegen 的类型推导不受影响；
 * - `v.string().meta({ title: "..." })` 在 TypeScript 里可见；
 * - 不依赖任何额外包，也不需要改 `convex` 包本身。
 */

import { v as convexV } from "convex/values";
import type {
  GenericValidator,
  PropertyValidators,
  Validator,
} from "convex/values";

/** 字段元数据，语义类似 PostgreSQL 的列注释。 */
export interface ValidatorMeta {
  /** 字段标题（dashboard 显示），必填。 */
  title: string;
  /** 更长的字段说明，可选。 */
  description?: string;
}

/** validator -> 元数据；用 WeakMap 避免污染 validator 本身（不参与序列化）。 */
const metadata = new WeakMap<object, ValidatorMeta>();

/** `.meta()` 的返回类型；链式调用仍然得到原 validator 类型。 */
export type WithMeta<T> = T & {
  meta(meta: ValidatorMeta): WithMeta<T>;
};

/**
 * 泛型工厂不能用 `infer` 重映射：TypeScript 会把类型参数替换成约束，
 * `v.object({ a: v.string() })` 的字段类型会退化成 `Record<string, any>`。
 * 这里为每个泛型工厂手写一份保留类型参数的签名。
 */
type GenericFactories = {
  id: <TableName extends string>(
    tableName: TableName,
  ) => WithMeta<ReturnType<typeof convexV.id<TableName>>>;
  literal: <T extends string | number | bigint | boolean>(
    value: T,
  ) => WithMeta<ReturnType<typeof convexV.literal<T>>>;
  array: <T extends Validator<any, "required", any>>(
    element: T,
  ) => WithMeta<ReturnType<typeof convexV.array<T>>>;
  object: <T extends PropertyValidators>(
    fields: T,
  ) => WithMeta<ReturnType<typeof convexV.object<T>>>;
  record: <
    K extends Validator<string, "required", any>,
    V extends Validator<any, "required", any>,
  >(
    keys: K,
    values: V,
  ) => WithMeta<ReturnType<typeof convexV.record<K, V>>>;
  union: <T extends Validator<any, "required", any>[]>(
    ...members: T
  ) => WithMeta<ReturnType<typeof convexV.union<T>>>;
  optional: <T extends GenericValidator>(
    value: T,
  ) => WithMeta<ReturnType<typeof convexV.optional<T>>>;
  nullable: <T extends Validator<any, "required", any>>(
    value: T,
  ) => WithMeta<ReturnType<typeof convexV.nullable<T>>>;
};

/** 把 `v` 的每个工厂函数的返回值包成 `WithMeta<...>`。 */
type MetaBuilder<T> = {
  // `function` 的签名本身很长且很少用 meta，原样保留以免再次退化。
  [K in Exclude<keyof T, keyof GenericFactories | "function">]: T[K] extends (
    ...args: infer Args
  ) => infer Result
    ? (...args: Args) => WithMeta<Result & object>
    : T[K];
} & (T extends typeof convexV ? GenericFactories : {});

/**
 * 给单个 validator 挂上 `meta()`。
 *
 * 同一个 validator 只挂一次（重复包装无副作用）；`title` 为空时直接抛错，
 * 避免 dashboard 出现没有标题的字段。
 */
function withMeta<T extends object>(validator: T): WithMeta<T> {
  if (typeof (validator as { meta?: unknown }).meta !== "function") {
    Object.defineProperty(validator, "meta", {
      configurable: true,
      enumerable: false,
      value(this: T, meta: ValidatorMeta) {
        if (!meta || typeof meta.title !== "string" || !meta.title.trim()) {
          throw new Error("Validator meta.title is required.");
        }
        metadata.set(this, {
          title: meta.title,
          ...(meta.description ? { description: meta.description } : {}),
        });
        return this;
      },
    });
  }
  return validator as WithMeta<T>;
}

/**
 * 包装一个 validator 构建器（`v`），让它的工厂方法支持 `.meta()`。
 *
 * `@vultro/core` 根导出默认就是包装后的版本；需要保留官方 `v` 的调用方
 * 也可以手动包装任意兼容构建器。
 */
export function describeValidators<T extends object>(
  builder: T,
): MetaBuilder<T> {
  const wrapped = new Map<PropertyKey, unknown>();
  return new Proxy(builder, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      const cached = wrapped.get(property);
      if (cached) return cached;
      const factory = (...args: unknown[]) => {
        const result = value.apply(target, args);
        return result && typeof result === "object"
          ? withMeta(result as object)
          : result;
      };
      wrapped.set(property, factory);
      return factory;
    },
  }) as MetaBuilder<T>;
}

/** 读取通过 `.meta()` 写入的元数据；没有则返回 `undefined`。 */
export function validatorMeta(validator: unknown): ValidatorMeta | undefined {
  if (!validator || typeof validator !== "object") return undefined;
  return metadata.get(validator);
}

/** 默认导出的 `v`：包装后的 validator 构建器，由根入口直接复用。 */
export const v = describeValidators(convexV);
