import { describe, expect, test } from "bun:test";
import { createTestBackend } from "@vultro/test";
import { api } from "../convex/_generated/api";
import schema from "../convex/schema";
import * as todos from "../convex/todos";
import * as counterModule from "../components/counter/convex/counter";
import counterSchema from "../components/counter/convex/schema";

function setup() {
  return createTestBackend({
    modules: { "todos.ts": todos, "schema.ts": schema },
    components: {
      counter: { schema: counterSchema, modules: { counter: counterModule } },
    },
  });
}

describe("play counter component", () => {
  test("component tables are isolated from the app's", async () => {
    const t = setup();
    try {
      await t.runtime.runComponentMutation("counter", "counter:add", {
        text: "component item",
      });
      await t.mutation(api.todos.add, { text: "app todo" });

      const componentItems = await t.runtime.runComponentQuery(
        "counter",
        "counter:list",
        {},
      );
      expect(componentItems.result).toEqual([
        expect.objectContaining({ text: "component item" }),
      ]);

      const appTodos = await t.query(api.todos.list);
      expect(appTodos).toEqual([expect.objectContaining({ text: "app todo" })]);
    } finally {
      await t.close();
    }
  });

  test("a component can clear its own table", async () => {
    const t = setup();
    try {
      await t.runtime.runComponentMutation("counter", "counter:add", { text: "one" });
      await t.runtime.runComponentMutation("counter", "counter:clear", {});
      const items = await t.runtime.runComponentQuery("counter", "counter:list", {});
      expect(items.result).toEqual([]);
    } finally {
      await t.close();
    }
  });
});
