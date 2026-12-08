import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { mutation, query } from "@vultro/core";
import { mysqlStore } from "../../docstore-mysql/src/index.ts";
import "../../docstore-mysql/src/runtime.ts";
import { createNodeRuntime, type NodeRuntime } from "../src/index.ts";
import { createMysqlTestContext } from "./mysql";

/**
 * End-to-end tests for the Node runtime + a real MySQL / TiDB.
 *
 * Node has no built-in SQL client, so `mysql2` creates the connection here and adapts it
 * into core's `MysqlClientLike`; the Bun runtime uses the built-in `SQL` instead (see
 * packages/runtime-bun/test/mysql.ts).
 *
 * A connection string must be provided explicitly so CI never depends on an external
 * database:
 *
 * ```bash
 * VULTRO_TEST_MYSQL_URL='mysql://...' bun test
 * ```
 *
 * The whole group is skipped when it is not set. The connection string is only read from
 * the environment and never committed.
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

const mysqlUrl = process.env.VULTRO_TEST_MYSQL_URL;

describe("Node runtime: MySQL", () => {
  test.skipIf(!mysqlUrl)(
    "mutation / query / search / restart all go through the real MySQL",
    async () => {
      const mysql = await createMysqlTestContext(mysqlUrl!);
      let runtime: NodeRuntime | undefined;
      let restarted: NodeRuntime | undefined;

      try {
        runtime = await createNodeRuntime({
          schema,
          modules,
          mysql: mysql.client,
          docStore: mysqlStore(),
          blobs: "none",
        });

        await runtime.runtime.runPublicMutation("notes:add", { text: "hello mysql" });
        await runtime.runtime.runPublicMutation("notes:add", {
          text: "hello tidb",
        });
        await runtime.flush();

        const list = (await runtime.runtime.runPublicQuery("notes:list", {}))
          .result as Array<{ text: string }>;
        expect(list.map((note) => note.text).sort()).toEqual([
          "hello mysql",
          "hello tidb",
        ]);

        const search = (
          await runtime.runtime.runPublicQuery("notes:search", { term: "tidb" })
        ).result as Array<{ text: string }>;
        expect(search.map((note) => note.text)).toEqual(["hello tidb"]);

        // The new runtime restores from MySQL alone, proving the data really landed in the
        // database instead of an in-memory cache.
        restarted = await createNodeRuntime({
          schema,
          modules,
          mysql: mysql.client,
          docStore: mysqlStore(),
          blobs: "none",
        });
        const after = (await restarted.runtime.runPublicQuery("notes:list", {}))
          .result as Array<{ text: string }>;
        expect(after).toHaveLength(2);
      } finally {
        await runtime?.close();
        await restarted?.close();
        await mysql.close();
      }
    },
    120_000,
  );
});
