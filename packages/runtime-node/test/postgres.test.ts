import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { mutation, query } from "@vultro/core";
import { createPostgresTestContext } from "./postgres";
import { pgStore } from "../../docstore-postgres/src/index.ts";
import "../../docstore-postgres/src/runtime.ts";
import { createNodeRuntime, type NodeRuntime } from "../src/index.ts";

/**
 * End-to-end tests for the Node runtime + a real Postgres (Neon).
 *
 * A connection string must be provided explicitly so CI never depends on an external
 * database:
 *
 * ```bash
 * VULTRO_TEST_POSTGRES_URL='postgresql://...' bun test
 * ```
 *
 * The whole group is skipped when it is not set. The connection string is only read from
 * the environment and never committed.
 *
 * Remote Neon has high DDL / query latency, so the group may take about a minute; the unit
 * test timeout is set to 120s.
 */

const schema = defineSchema({
  notes: defineTable({
    text: v.string(),
    done: v.boolean(),
  })
    .index("by_text", ["text"])
    .searchIndex("search_text", {
      searchField: "text",
      filterFields: ["done"],
    }),
});

const modules = {
  notes: {
    add: mutation({
      args: { text: v.string() },
      handler: async (ctx: any, args: { text: string }) =>
        ctx.db.insert("notes", { text: args.text, done: false }),
    }),
    list: query({
      args: {},
      handler: async (ctx: any) => ctx.db.query("notes").collect(),
    }),
    search: query({
      args: { term: v.string() },
      handler: async (ctx: any, args: { term: string }) =>
        ctx.db
          .query("notes")
          .withSearchIndex("search_text", (q: any) => q.search("text", args.term))
          .collect(),
    }),
  },
};

const postgresUrl = process.env.VULTRO_TEST_POSTGRES_URL;

describe("Node runtime: Postgres", () => {
  test.skipIf(!postgresUrl)(
    "mutation / query / search / restart all go through the real Postgres",
    async () => {
      const pg = await createPostgresTestContext(postgresUrl!);
      let runtime: NodeRuntime | undefined;
      let restarted: NodeRuntime | undefined;

      try {
        runtime = await createNodeRuntime({
          schema,
          modules,
          postgres: pg.client,
          docStore: pgStore(),
          blobs: "none",
        });

        await runtime.runtime.runPublicMutation("notes:add", { text: "hello neon" });
        await runtime.runtime.runPublicMutation("notes:add", {
          text: "hello postgres",
        });
        await runtime.flush();

        const list = (await runtime.runtime.runPublicQuery("notes:list", {}))
          .result as Array<{ text: string }>;
        expect(list.map((note) => note.text).sort()).toEqual([
          "hello neon",
          "hello postgres",
        ]);

        const search = (
          await runtime.runtime.runPublicQuery("notes:search", { term: "neon" })
        ).result as Array<{ text: string }>;
        expect(search.map((note) => note.text)).toEqual(["hello neon"]);

        // The new runtime restores from Postgres alone, proving the data really landed in
        // the database instead of an in-memory cache.
        restarted = await createNodeRuntime({
          schema,
          modules,
          postgres: pg.client,
          docStore: pgStore(),
          blobs: "none",
        });
        const after = (await restarted.runtime.runPublicQuery("notes:list", {}))
          .result as Array<{ text: string }>;
        expect(after).toHaveLength(2);
      } finally {
        await runtime?.close();
        await restarted?.close();
        await pg.close();
      }
    },
    120_000,
  );
});
