import { describe, expect, test } from "bun:test";
import { createTestBackend } from "@vultro/test";
import type { Doc, Id } from "../convex/_generated/dataModel";
import schema from "../convex/schema";
import * as todos from "../convex/todos";

/**
 * Tests for the play app's Todo business functions.
 *
 * They import the production `convex/todos.ts` and `convex/schema.ts` directly,
 * and `@vultro/test` runs the real Runtime on in-memory SQLite without a server.
 */
function createBackend() {
  return createTestBackend({
    modules: {
      "todos.ts": todos,
      "schema.ts": schema,
    },
  });
}

describe("todos business functions", () => {
  test("add / list / toggle / updateText / clearCompleted / remove", async () => {
    const t = createBackend();
    try {
      const first = await t.mutation<Id<"todos">>("todos:add", {
        text: "  first todo  ",
      });
      const second = await t.mutation<Id<"todos">>("todos:add", { text: "second todo" });
      expect(typeof first).toBe("string");
      expect(typeof second).toBe("string");

      let list = await t.query<Doc<"todos">[]>("todos:list");
      expect(list).toHaveLength(2);
      expect(list.some((todo) => todo.text === "first todo")).toBe(true);

      await t.mutation("todos:toggle", { id: first });
      list = await t.query<Doc<"todos">[]>("todos:list");
      expect(list.find((todo) => todo._id === first)?.completed).toBe(true);

      await t.mutation("todos:updateText", {
        id: second,
        text: "second todo (edited)",
      });
      list = await t.query<Doc<"todos">[]>("todos:list");
      expect(list.find((todo) => todo._id === second)?.text).toBe("second todo (edited)");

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

  test("empty and over-long text are rejected", async () => {
    const t = createBackend();
    try {
      await expect(t.mutation("todos:add", { text: "   " })).rejects.toThrow(
        /cannot be empty/,
      );
      await expect(t.mutation("todos:add", { text: "x".repeat(501) })).rejects.toThrow(
        /500/,
      );
      expect(await t.query("todos:list")).toHaveLength(0);
    } finally {
      await t.close();
    }
  });

  test("argument validation for missing / malformed ids", async () => {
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
