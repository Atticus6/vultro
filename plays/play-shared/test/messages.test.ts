import { describe, expect, test } from "bun:test";
import { createTestBackend } from "@vultro/test";
import type { Doc } from "../convex/_generated/dataModel";
import * as messages from "../convex/messages";
import schema from "../convex/schema";

/**
 * Tests for the messages business functions and schema descriptions.
 *
 * Two things are verified:
 * - the `v` exported by `@vultro/core` supports `.meta({ title, description })`,
 *   and field titles/descriptions reach the `getSchemas` output (read by the
 *   dashboard's Schema page);
 * - the wrapped validators are still official validators, so reads and writes
 *   are unaffected.
 */
function createBackend() {
  return createTestBackend({
    modules: {
      "messages.ts": messages,
      "schema.ts": schema,
    },
  });
}

describe("messages business functions", () => {
  test("send / list happy path", async () => {
    const t = createBackend();
    try {
      await t.mutation("messages:send", { body: "hello" });
      const list = await t.query<Doc<"messages">[]>("messages:list");
      expect(list).toHaveLength(1);
      expect(list[0]?.body).toBe("hello");
    } finally {
      await t.close();
    }
  });

  test("schema field descriptions show up in the getSchemas output", async () => {
    const t = createBackend();
    try {
      const schemas = await t.runtime.runQuery(
        "_system/frontend/getSchemas:default",
        {},
        { allowSystem: true },
      );
      const active = JSON.parse((schemas.result as { active: string }).active) as {
        tables: Array<{
          tableName: string;
          documentType: {
            value: Record<string, { title?: string; description?: string }>;
          };
        }>;
      };
      const messagesTable = active.tables.find((table) => table.tableName === "messages");
      expect(messagesTable?.documentType.value.body?.title).toBe("Message body");
      expect(messagesTable?.documentType.value.body?.description).toContain(
        "full-text index",
      );
      expect(messagesTable?.documentType.value.author?.title).toBe("Author");
      expect(messagesTable?.documentType.value.author?.description).toContain(
        "Optional author name",
      );
    } finally {
      await t.close();
    }
  });
});
