import { describe, expect, test } from "bun:test";
import { createTestBackend } from "@vultro/test";
import { api } from "../convex/_generated/api";
import * as demo from "../convex/demo";
import schema from "../convex/schema";
import * as todos from "../convex/todos";

/** Use the production convex/ modules to verify the storage / scheduler examples. */
function setup() {
  return createTestBackend({
    modules: {
      "demo.ts": demo,
      "todos.ts": todos,
      "schema.ts": schema,
    },
  });
}

describe("demo: ctx.storage / ctx.scheduler", () => {
  test("stores and reads a file", async () => {
    const t = setup();
    try {
      const saved = await t.action<{ storageId: string; url: string }>(
        api.demo.saveText,
        { content: "hello from vultro storage" },
      );
      expect(saved.storageId.length).toBeGreaterThan(0);
      expect(saved.url).toContain(saved.storageId);

      const text = await t.action(api.demo.readText, { storageId: saved.storageId });
      expect(text).toBe("hello from vultro storage");

      expect(t.runtime.storage.getMetadata(saved.storageId)).toMatchObject({
        size: "hello from vultro storage".length,
      });
    } finally {
      await t.close();
    }
  });

  test("schedules a todo and runs it when due", async () => {
    const t = setup();
    try {
      expect(await t.query(api.todos.list)).toHaveLength(0);

      const jobId = await t.mutation<string>(api.demo.scheduleTodo, {
        text: "from scheduler",
        delayMs: 60_000,
      });
      expect(typeof jobId).toBe("string");
      expect(t.runtime.listScheduledJobs({ state: "pending" }).jobs).toHaveLength(1);
      expect(await t.query(api.todos.list)).toHaveLength(0);

      const result = await t.runtime.runDueScheduledJobs(Date.now() + 61_000);
      expect(result.executed).toBe(1);
      expect(await t.query(api.todos.list)).toEqual([
        expect.objectContaining({ text: "from scheduler", completed: false }),
      ]);
      expect(t.runtime.scheduler.get(jobId)?.state).toBe("success");
    } finally {
      await t.close();
    }
  });
});
