import { v as convexV } from "convex/values";

/**
 * Vultro schema 扩展：给 validator 增加 `.description()`。
 *
 * Convex 官方 validator 没有描述字段；这里在不修改 `convex/values` 包的
 * 前提下，用 Proxy 包装 `v.*` 工厂，在每个返回的 validator 上挂一个
 * 非枚举的 `description(text)` 方法。描述文本存在 WeakMap 里，序列化到
 * dashboard SchemaJson 时由 `validatorDescription()` 读取。
 *
 * 之所以不直接改 `v.string()` 的 prototype：官方包没有导出 BaseValidator，
 * prototype 补丁在类型层也不可声明。Proxy 包装能同时保持：
 * - 运行时仍是官方 validator 实例，codegen 类型推导不变；
 * - `v.string().description("...")` 在 TypeScript 中可见；
 * - 不依赖 `@concavejs/*`，也不改 `convex` 包。
 */

const descriptions = new WeakMap<object, string>();

/** `.description()` 返回的 validator 类型；链式调用仍能拿回原类型。 */
export type Described<T> = T & {
  description(text: string): Described<T>;
};

type DescribedBuilder<T> = {
  [K in keyof T]: T[K] extends (...args: infer Args) => infer Result
    ? (...args: Args) => Described<Result & object>
    : T[K];
};

function withDescription<T extends object>(validator: T): Described<T> {
  if (typeof (validator as { description?: unknown }).description !== "function") {
    Object.defineProperty(validator, "description", {
      configurable: true,
      enumerable: false,
      value(this: T, text: string) {
        descriptions.set(this, text);
        return this;
      },
    });
  }
  return validator as Described<T>;
}

/**
 * 包装官方 `convex/values` 的 `v`，返回支持 `.description()` 的构建器。
 *
 * schema 里仍然从 `convex/values` 导入 `v`，只是经过这一层包装，避免
 * 应用代码依赖 Vultro 私有路径。
 */
export function describeValidators<T extends object>(builder: T): DescribedBuilder<T> {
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
          ? withDescription(result as object)
          : result;
      };
      wrapped.set(property, factory);
      return factory;
    },
  }) as DescribedBuilder<T>;
}

/** 读取 validator 上通过 `.description()` 写入的描述。 */
export function validatorDescription(validator: unknown): string | undefined {
  if (!validator || typeof validator !== "object") return undefined;
  return descriptions.get(validator);
}

/** 默认导出：已包装的 `v`，供不需要保留官方导入路径的调用方使用。 */
export const v = describeValidators(convexV);
