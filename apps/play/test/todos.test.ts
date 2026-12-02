import { describe, expect, test } from "bun:test";
import { createTestBackend } from "@vultro/test";
import type { Doc, Id } from "../convex/_generated/dataModel";
import schema from "../convex/schema";
import * as todos from "../convex/todos";

/**
 * play 应用的 Todo 业务函数测试。
 *
 * 这里直接 import 生产使用的 `convex/todos.ts` 和 `convex/schema.ts`，
 * 由 `@vultro/test` 在内存 SQLite 中运行真实 Runtime，不启动 server。
 */
function createBackend() {
  return createTestBackend({
    modules: {
      "todos.ts": todos,
      "schema.ts": schema,
    },
  });
}

describe("todos 业务函数", () => {
  test("add / list / toggle / updateText / clearCompleted / remove", async () => {
    const t = createBackend();
    try {
      const first = await t.mutation<Id<"todos">>("todos:add", {
        text: "  第一条 todo  ",
      });
      const second = await t.mutation<Id<"todos">>("todos:add", { text: "第二条 todo" });
      expect(typeof first).toBe("string");
      expect(typeof second).toBe("string");

      let list = await t.query<Doc<"todos">[]>("todos:list");
      expect(list).toHaveLength(2);
      expect(list.some((todo) => todo.text === "第一条 todo")).toBe(true);

      await t.mutation("todos:toggle", { id: first });
      list = await t.query<Doc<"todos">[]>("todos:list");
      expect(list.find((todo) => todo._id === first)?.completed).toBe(true);

      await t.mutation("todos:updateText", {
        id: second,
        text: "第二条 todo（已编辑）",
      });
      list = await t.query<Doc<"todos">[]>("todos:list");
      expect(list.find((todo) => todo._id === second)?.text).toBe(
        "第二条 todo（已编辑）",
      );

      const cleared = await t.mutation<number>("todos:clearCompleted");
      expect(cleared).toBe(1);
      list = await t.query<Doc<"todos">[]>("todos:list");
      expect(list).toHaveLength(1);
      expect(list[0]!._id).toBe(second);

      await t.mutation("todos:remove", { id: second });
      expect(await t.query("todos:list")).toHaveLength(0);
    } finally {
      await t.close();
    }
  });

  test("空文本与超长文本会被拒绝", async () => {
    const t = createBackend();
    try {
      await expect(t.mutation("todos:add", { text: "   " })).rejects.toThrow(/不能为空/);
      await expect(t.mutation("todos:add", { text: "x".repeat(501) })).rejects.toThrow(
        /500/,
      );
      expect(await t.query("todos:list")).toHaveLength(0);
    } finally {
      await t.close();
    }
  });

  test("不存在 / 错误 ID 的参数校验", async () => {
    const t = createBackend();
    try {
      await expect(t.mutation("todos:toggle", { id: "not-a-convex-id" })).rejects.toThrow(
        /invalid document ID/i,
      );
    } finally {
      await t.close();
    }
  });
});
