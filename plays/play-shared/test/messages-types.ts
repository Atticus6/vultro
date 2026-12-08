import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { api } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";

/**
 * Compile-time type regression tests.
 *
 * `bun test` never executes this file; it only participates in
 * `bun run typecheck`: if `api.messages.*` degrades to `any`, the `Equal`
 * assertions below fail immediately.
 */

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

type Expect<T extends true> = T;
type IsAny<T> = 0 extends 1 & T ? true : false;

/** `messages:send` args must be `{ body: string }`, never any. */
type SendArgs = FunctionArgs<typeof api.messages.send>;
type _SendArgsNotAny = Expect<Equal<IsAny<SendArgs>, false>>;
type _SendArgsShape = Expect<Equal<SendArgs, { body: string }>>;

/** `messages:send` returns `Id<"messages">`. */
type SendResult = FunctionReturnType<typeof api.messages.send>;
type _SendResultNotAny = Expect<Equal<IsAny<SendResult>, false>>;
type _SendResultShape = Expect<Equal<SendResult, Id<"messages">>>;

/** `messages:list` returns `Doc<"messages">[]`. */
type ListResult = FunctionReturnType<typeof api.messages.list>;
type _ListResultNotAny = Expect<Equal<IsAny<ListResult>, false>>;
type _ListResultShape = Expect<Equal<ListResult, Doc<"messages">[]>>;

/** `todos:toggle` args must be `{ id: Id<"todos"> }`. */
type ToggleArgs = FunctionArgs<typeof api.todos.toggle>;
type _ToggleArgs = Expect<Equal<ToggleArgs, { id: Id<"todos"> }>>;

/** Internal functions are only reachable through `internal`, never the public api. */
type _NoPublicSecret = Expect<
  Equal<"secret" extends keyof typeof api.e2e ? true : false, false>
>;

export {};
