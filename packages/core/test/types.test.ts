/**
 * 类型层回归：`v` 的 meta 包装不能破坏 `Infer` 的字段推断。
 *
 * 这些断言只在 `bun check` 时生效，运行时不产生测试。
 */

import type { Infer, VFloat64, VString } from "convex/values";

import { v } from "../src/schema-values.ts";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
type Assert<T extends true> = T;

type ObjectType = Infer<
  ReturnType<typeof v.object<{ name: VString<string>; age: VFloat64<number> }>>
>;
type _Object = Assert<Equal<ObjectType, { name: string; age: number }>>;

type OptionalType = Infer<ReturnType<typeof v.optional<VString<string>>>>;
type _Optional = Assert<Equal<OptionalType, string | undefined>>;

type UnionType = Infer<
  ReturnType<typeof v.union<[VString<string>, VFloat64<number>]>>
>;
type _Union = Assert<Equal<UnionType, string | number>>;

type ArrayType = Infer<ReturnType<typeof v.array<VFloat64<number>>>>;
type _Array = Assert<Equal<ArrayType, number[]>>;

type LiteralType = Infer<ReturnType<typeof v.literal<"a">>>;
type _Literal = Assert<Equal<LiteralType, "a">>;
