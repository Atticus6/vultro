import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { mutation, query } from "@vultro/core";
import { createPostgresTestContext } from "./postgres";
import { pgStore } from "../../docstore-postgres/src/index.ts";
import "../../docstore-postgres/src/runtime.ts";
import { createNodeRuntime, type NodeRuntime } from "../src/index.ts";

/**
 * Node 运行时 + 真实 Postgres（Neon）的端到端测试。
 *
 * 需要显式提供连接串，避免 CI 依赖外部数据库：
 *
 * ```bash
 * VULTRO_TEST_POSTGRES_URL='postgresql://...' bun test
 * ```
 *
 * 没有设置时整组测试跳过。连接串只从环境变量读取，不写进仓库。
 *
 * 远端 Neon 的 DDL / 查询延迟较高，整组测试可能跑 1 分钟左右；
 * 单测超时设为 120s。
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

describe("Node runtime · Postgres", () => {
  test.skipIf(!postgresUrl)(
    "mutation / query / search / restart 都走真实 Postgres",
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

        // 新 runtime 只靠 Postgres 恢复，验证数据真的落库而不是内存缓存。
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
