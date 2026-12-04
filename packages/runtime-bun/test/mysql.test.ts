import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { mutation, query } from "@vultro/core";
import { mysqlStore } from "../../docstore-mysql/src/index.ts";
import "../../docstore-mysql/src/runtime.ts";
import { createBunRuntime, type BunRuntime } from "../src/index.ts";
import { createMysqlTestContext } from "./mysql";

/**
 * Bun 运行时 + 真实 MySQL / TiDB 的端到端测试。
 *
 * 这里直接用 Bun 1.4 内置的 `SQL` 客户端连接 MySQL / TiDB，验证
 * “Bun 不需要 mysql2 / pg 驱动也能跑通运行时” 的目标。
 *
 * 需要显式提供连接串，避免 CI 依赖外部数据库：
 *
 * ```bash
 * VULTRO_TEST_MYSQL_URL='mysql://...' bun test
 * ```
 *
 * 没有设置时整组测试跳过。连接串只从环境变量读取，不写进仓库。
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

describe("Bun runtime · MySQL", () => {
  test.skipIf(!mysqlUrl)(
    "mutation / query / search / restart 都走真实 MySQL",
    async () => {
      const mysql = await createMysqlTestContext(mysqlUrl!);
      let runtime: BunRuntime | undefined;
      let restarted: BunRuntime | undefined;

      try {
        runtime = await createBunRuntime({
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

        // 新 runtime 只靠 MySQL 恢复，验证数据真的落库而不是内存缓存。
        restarted = await createBunRuntime({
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
