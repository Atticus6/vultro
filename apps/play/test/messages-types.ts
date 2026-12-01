import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { api } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";

/**
 * 编译期类型回归测试。
 *
 * 这个文件不会被 `bun test` 执行，只参与 `bun run typecheck`：
 * 如果 `api.messages.*` 退化成 `any`，下面的 `Equal` 断言会立即报错。
 */

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

type Expect<T extends true> = T;
type IsAny<T> = 0 extends 1 & T ? true : false;

/** `messages:send` 的参数必须是 `{ body: string }`，不能是 any。 */
type SendArgs = FunctionArgs<typeof api.messages.send>;
type _SendArgsNotAny = Expect<Equal<IsAny<SendArgs>, false>>;
type _SendArgsShape = Expect<Equal<SendArgs, { body: string }>>;

/** `messages:send` 返回 `Id<"messages">`。 */
type SendResult = FunctionReturnType<typeof api.messages.send>;
type _SendResultNotAny = Expect<Equal<IsAny<SendResult>, false>>;
type _SendResultShape = Expect<Equal<SendResult, Id<"messages">>>;

/** `messages:list` 返回 `Doc<"messages">[]`。 */
type ListResult = FunctionReturnType<typeof api.messages.list>;
type _ListResultNotAny = Expect<Equal<IsAny<ListResult>, false>>;
type _ListResultShape = Expect<Equal<ListResult, Doc<"messages">[]>>;

/** `todos:toggle` 的参数必须是 `{ id: Id<"todos"> }`。 */
type ToggleArgs = FunctionArgs<typeof api.todos.toggle>;
type _ToggleArgs = Expect<Equal<ToggleArgs, { id: Id<"todos"> }>>;

/** 内部函数只能从 `internal` 访问，不能出现在公开 api 中。 */
type _NoPublicSecret = Expect<Equal<"secret" extends keyof typeof api.e2e ? true : false, false>>;

export {};
