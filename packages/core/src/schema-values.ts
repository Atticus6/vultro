import { v as convexV } from "convex/values";

/**
 * Vultro schema extension: add `.meta()` metadata to validators.
 *
 * Convex's official validators have no field title / description; here, without modifying
 * the `convex/values` package, we wrap the `v.*` factories in a Proxy and attach a
 * non-enumerable `meta({ title, description? })` method to each returned validator.
 * Metadata is stored in a WeakMap, and is read by `validatorMeta()` when serializing to
 * dashboard SchemaJson.
 *
 * `title` is required and `description` is optional, with semantics similar to a
 * PostgreSQL column comment. The reason we don't patch the `v.string()` prototype
 * directly: the official package doesn't export BaseValidator, nor can prototype patches
 * be declared at the type level. Proxy wrapping preserves all of the following:
 * - at runtime they remain official validator instances, and codegen type inference is
 *   unchanged;
 * - `v.string().meta({ title: "..." })` is visible in TypeScript;
 * - no dependency on `@concavejs/*`, and no changes to the `convex` package.
 */

export interface ValidatorMeta {
  /** Field title shown in the dashboard; required. */
  title: string;
  /** Longer field description, optional. */
  description?: string;
}

const metadata = new WeakMap<object, ValidatorMeta>();

/** Validator type returned by `.meta()`; chained calls still yield the original type. */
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
 * Wraps `v` from the official `convex/values`, returning builders that support `.meta()`.
 *
 * The `@vultro/core` root export already uses this wrapper by default; callers that need
 * to keep the official import path can also use it to wrap manually.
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

/** Reads the metadata written on a validator via `.meta()`. */
export function validatorMeta(validator: unknown): ValidatorMeta | undefined {
  if (!validator || typeof validator !== "object") return undefined;
  return metadata.get(validator);
}

/** Default export: the wrapped `v`; reused by the `@vultro/core` root export. */
export const v = describeValidators(convexV);
