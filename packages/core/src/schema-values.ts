import { v as convexV } from "convex/values";

/**
 * Vultro schema 扩展：给 validator 增加 `.meta()` 元数据。
 *
 * Convex 官方 validator 没有字段标题 / 描述；这里在不修改 `convex/values`
 * 包的前提下，用 Proxy 包装 `v.*` 工厂，在每个返回的 validator 上挂一个
 * 非枚举的 `meta({ title, description? })` 方法。元数据存在 WeakMap 里，
 * 序列化到 dashboard SchemaJson 时由 `validatorMeta()` 读取。
 *
 * `title` 必填，`description` 选填，语义类似 PostgreSQL 的 column comment。
 * 之所以不直接改 `v.string()` 的 prototype：官方包没有导出 BaseValidator，
 * prototype 补丁在类型层也不可声明。Proxy 包装能同时保持：
 * - 运行时仍是官方 validator 实例，codegen 类型推导不变；
 * - `v.string().meta({ title: "..." })` 在 TypeScript 中可见；
 * - 不依赖 `@concavejs/*`，也不改 `convex` 包。
 */

export interface ValidatorMeta {
  /** 面向 dashboard 展示的字段标题，必填。 */
  title: string;
  /** 更长的字段说明，选填。 */
  description?: string;
}

const metadata = new WeakMap<object, ValidatorMeta>();

/** `.meta()` 返回的 validator 类型；链式调用仍能拿回原类型。 */
export type WithMeta<T> = T & {
  meta(meta: ValidatorMeta): WithMeta<T>;
};

type MetaBuilder<T> = {
  [K in keyof T]: T[K] extends (...args: infer Args) => infer Result
    ? (...args: Args) => WithMeta<Result & object>
    : T[K];
};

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
 * 包装官方 `convex/values` 的 `v`，返回支持 `.meta()` 的构建器。
 *
 * `@vultro/core` 根导出已经默认使用这层包装；需要保留官方 import 路径的
 * 调用方也可以用它手动包装。
 */
export function describeValidators<T extends object>(builder: T): MetaBuilder<T> {
  const wrapped = new Map<PropertyKey, unknown>();
  return new Proxy(builder, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      const cached = wrapped.get(property);
      if (cached) return cached;
      const factory = (...args: unknown[]) => {
        const result = value.apply(target, args);
        return result && typeof result === "object" ? withMeta(result as object) : result;
      };
      wrapped.set(property, factory);
      return factory;
    },
  }) as MetaBuilder<T>;
}

/** 读取 validator 上通过 `.meta()` 写入的元数据。 */
export function validatorMeta(validator: unknown): ValidatorMeta | undefined {
  if (!validator || typeof validator !== "object") return undefined;
  return metadata.get(validator);
}

/** 默认导出：已包装的 `v`；`@vultro/core` 根导出复用它。 */
export const v = describeValidators(convexV);
