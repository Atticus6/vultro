import { describe, expect, test } from "bun:test";
import { createTestBackend } from "@vultro/test";
import { api } from "../convex/_generated/api";
import * as documents from "../convex/documents";
import schema from "../convex/schema";

/** Verify action ctx.vectorSearch with the real documents module. */
function setup() {
  return createTestBackend({
    modules: {
      "documents.ts": documents,
      "schema.ts": schema,
    },
  });
}

const embedding = (axis: number): number[] =>
  Array.from({ length: 32 }, (_, index) => (index === axis ? 1 : 0));

describe("documents: vector search", () => {
  test("returns the cosine top-k and supports filters", async () => {
    const t = setup();
    try {
      await t.mutation(api.documents.add, {
        text: "x axis",
        channel: "general",
        embedding: embedding(0),
      });
      await t.mutation(api.documents.add, {
        text: "y axis",
        channel: "news",
        embedding: embedding(1),
      });

      const results = (await t.action(api.documents.search, {
        vector: embedding(0),
        limit: 1,
      })) as Array<{ _id: string; _score: number }>;
      expect(results).toHaveLength(1);
      expect(results[0]!._score).toBeCloseTo(1);

      const filtered = (await t.action(api.documents.search, {
        vector: embedding(0),
        limit: 10,
        channel: "news",
      })) as Array<{ _id: string; _score: number }>;
      expect(filtered).toHaveLength(1);
      expect(filtered[0]!._score).toBeCloseTo(0);
    } finally {
      await t.close();
    }
  });
});
