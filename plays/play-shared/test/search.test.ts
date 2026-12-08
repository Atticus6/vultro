import { describe, expect, test } from "bun:test";
import { createTestBackend } from "@vultro/test";
import { api } from "../convex/_generated/api";
import * as messages from "../convex/messages";
import schema from "../convex/schema";

/** Verify schema searchIndex + withSearchIndex with the real messages module. */
function setup() {
  return createTestBackend({
    modules: {
      "messages.ts": messages,
      "schema.ts": schema,
    },
  });
}

describe("messages: full-text search", () => {
  test("searches the body and filters by author", async () => {
    const t = setup();
    try {
      await t.run(async (ctx) => {
        await ctx.db.insert("messages", { body: "hello world", author: "alice" });
        await ctx.db.insert("messages", { body: "hello convex", author: "bob" });
        await ctx.db.insert("messages", { body: "unrelated", author: "alice" });
      });

      const hello = (await t.query(api.messages.search, {
        term: "hel",
      })) as Array<{ body: string }>;
      expect(hello.map((doc) => doc.body).sort()).toEqual([
        "hello convex",
        "hello world",
      ]);

      const alice = (await t.query(api.messages.search, {
        term: "hello",
        author: "alice",
      })) as Array<{ body: string }>;
      expect(alice).toHaveLength(1);
      expect(alice[0]!.body).toBe("hello world");
    } finally {
      await t.close();
    }
  });
});
