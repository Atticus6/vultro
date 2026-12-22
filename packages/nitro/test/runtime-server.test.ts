/** server runtime 辅助函数省略参数时的回归测试。 */
import { afterEach, describe, expect, test } from "bun:test";
import { setConvexRuntime } from "@vultro/cli/nitro-shared/state";
import {
  runAction,
  runInternalMutation,
  runInternalQuery,
  runMutation,
  runQuery,
} from "../src/runtime/server.ts";

interface RunRecord {
  method: string;
  path: string;
  args: Record<string, unknown>;
  options?: Record<string, unknown>;
}

const calls: RunRecord[] = [];

/** 构造只记录调用的假 Engine 运行时，覆盖 Query / Mutation / Action。 */
function installRuntime() {
  calls.length = 0;
  const engine = {
    async runQuery(
      path: string,
      args: Record<string, unknown>,
      options?: Record<string, unknown>,
    ) {
      calls.push({ method: "query", path, args, options });
      return null;
    },
    async runMutation(
      path: string,
      args: Record<string, unknown>,
      options?: Record<string, unknown>,
    ) {
      calls.push({ method: "mutation", path, args, options });
      return { value: null, version: 1 };
    },
    async runAction(
      path: string,
      args: Record<string, unknown>,
      options?: Record<string, unknown>,
    ) {
      calls.push({ method: "action", path, args, options });
      return null;
    },
  };
  setConvexRuntime({
    engine: engine as never,
    http: (() => undefined) as never,
    sync: {} as never,
  });
}

afterEach(() => {
  setConvexRuntime(undefined);
});

/** 生成最小函数引用；getFunctionName 只读取 functionName 符号。 */
function reference(name: string): any {
  return {
    [Symbol.for("functionName")]: name,
  };
}

describe("nitro runtime server helpers", () => {
  test("省略 args 时传入空对象，显式参数保持不变", async () => {
    installRuntime();
    await runQuery(reference("todos:list"));
    await runMutation(reference("todos:add"), { text: "x" });
    await runAction(reference("todos:cleanup"));
    await runInternalMutation(reference("todos:internalMutation"));
    await runInternalQuery(reference("todos:internalQuery"));

    expect(calls).toEqual([
      { method: "query", path: "todos:list", args: {}, options: undefined },
      {
        method: "mutation",
        path: "todos:add",
        args: { text: "x" },
        options: undefined,
      },
      { method: "action", path: "todos:cleanup", args: {}, options: undefined },
      {
        method: "mutation",
        path: "todos:internalMutation",
        args: {},
        options: { allowInternal: true },
      },
      {
        method: "query",
        path: "todos:internalQuery",
        args: {},
        options: { allowInternal: true },
      },
    ]);
  });
});
