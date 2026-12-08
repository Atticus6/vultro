import { mysqlStore } from "../../docstore-mysql/src/index.ts";
import "../../docstore-mysql/src/runtime.ts";
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { D1AsyncQueryBuilder, D1AsyncTransaction } from "../src/d1-query.ts";
import {
  createMysqlDocumentStore,
  translateMysqlSql,
  type MysqlClientLike,
} from "../../docstore-mysql/src/mysql.ts";
import { readSchema } from "../src/schema.ts";
import { mutation, query } from "../src/index.ts";
import { Runtime } from "../src/runtime.ts";
import { createSqlExecutorFromQueryable } from "../src/sql.ts";

const rawSchema = defineSchema({
  docs: defineTable({
    text: v.string(),
    channel: v.string(),
    embedding: v.array(v.number()),
  })
    .searchIndex("search_text", {
      searchField: "text",
      filterFields: ["channel"],
    })
    .vectorIndex("by_embedding", {
      vectorField: "embedding",
      dimensions: 3,
      filterFields: ["channel"],
    }),
});

/** Re-translates the adapter's MySQL SQL back to SQLite, for flow tests without a MySQL server. */
function mysqlToSqlite(sql: string): string {
  return (
    sql
      .replace(/\bREPLACE\s+INTO\b/gi, "INSERT OR REPLACE INTO")
      .replace(/\bINSERT\s+IGNORE\s+INTO\b/gi, "INSERT OR IGNORE INTO")
      .replace(
        /BIGINT\s+AUTO_INCREMENT\s+PRIMARY\s+KEY/gi,
        "INTEGER PRIMARY KEY AUTOINCREMENT",
      )
      .replace(/\bDOUBLE\b/g, "REAL")
      // The prefix length MySQL adds to TEXT key columns is unsupported by SQLite, so
      // it is stripped when translating back.
      .replace(/\b(\w+)\(191\)/gi, "$1")
      .replace(/CREATE\s+INDEX\s+(?!IF\s+NOT\s+EXISTS)/gi, "CREATE INDEX IF NOT EXISTS ")
      .replace(/START TRANSACTION/gi, "BEGIN")
  );
}

function createFakeMysql(): MysqlClientLike {
  const db = new Database(":memory:");
  return {
    async query<T = Record<string, unknown>>(text: string, values?: unknown[]) {
      const sql = mysqlToSqlite(text);
      const head = sql.trimStart().slice(0, 6).toLowerCase();
      if (head === "select") {
        return { rows: db.query(sql).all(...((values ?? []) as never[])) as T[] };
      }
      const result = db.run(sql, ...((values ?? []) as never[]));
      return {
        rows: [] as T[],
        affectedRows: result.changes,
        insertId: Number(result.lastInsertRowid),
      };
    },
  };
}

async function insertDocs(
  store: ReturnType<typeof createMysqlDocumentStore>,
  docs: Array<{ text: string; channel: string; embedding: number[] }>,
): Promise<string[]> {
  const tx = new D1AsyncTransaction(
    store as unknown as ConstructorParameters<typeof D1AsyncTransaction>[0],
    store.nextCommitTs(),
  );
  const ids = docs.map((doc) => tx.insert("docs", doc));
  await tx.commit();
  return ids;
}

describe("MySQL document store", () => {
  test("dialect translation: AUTO_INCREMENT / REPLACE / INSERT IGNORE", () => {
    expect(
      translateMysqlSql(
        "CREATE TABLE h (seq INTEGER PRIMARY KEY AUTOINCREMENT, at REAL)",
      ),
    ).toBe("CREATE TABLE h (seq BIGINT AUTO_INCREMENT PRIMARY KEY, at DOUBLE)");
    expect(
      translateMysqlSql(
        "INSERT INTO t (id, value) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value",
      ),
    ).toBe("REPLACE INTO t (id, value) VALUES (?, ?)");
    expect(translateMysqlSql("INSERT OR IGNORE INTO t (id) VALUES (?)")).toBe(
      "INSERT IGNORE INTO t (id) VALUES (?)",
    );
    expect(translateMysqlSql("CREATE INDEX IF NOT EXISTS idx ON t (id)")).toBe(
      "CREATE INDEX idx ON t (id)",
    );
    expect(translateMysqlSql('CREATE TABLE t (at INTEGER NOT NULL, "window" TEXT)')).toBe(
      "CREATE TABLE t (at BIGINT NOT NULL, `window` TEXT)",
    );
  });

  test("writes / search / vector / restart recovery", async () => {
    const client = createFakeMysql();
    const store = createMysqlDocumentStore(readSchema(rawSchema), client);
    await store.load();
    const ids = await insertDocs(store, [
      { text: "hello mysql", channel: "general", embedding: [1, 0, 0] },
      { text: "hello convex", channel: "news", embedding: [0, 1, 0] },
      { text: "other", channel: "general", embedding: [0, 0, 1] },
    ]);
    await store.flush();

    const table = store.getTable("docs");
    expect(await store.scanAsync(table)).toHaveLength(3);
    for (const id of ids) {
      expect(await store.getAsync(table, id)).not.toBeNull();
    }

    const read = new D1AsyncTransaction(
      store as unknown as ConstructorParameters<typeof D1AsyncTransaction>[0],
      store.nextCommitTs(),
      true,
    );
    const search = (await new D1AsyncQueryBuilder(read, "docs")
      .withSearchIndex("search_text", (q) =>
        q.search("text", "hello").eq("channel", "general"),
      )
      .collect()) as unknown as Array<{ text: string }>;
    expect(search).toHaveLength(1);
    expect(search[0]!.text).toBe("hello mysql");

    const index = table.vectorIndexes!.get("by_embedding")!;
    expect(await store.vectorEntries(table, index)).toHaveLength(3);

    const restarted = createMysqlDocumentStore(readSchema(rawSchema), client);
    await restarted.load();
    expect(await restarted.scanAsync(restarted.getTable("docs"))).toHaveLength(3);
  });

  test("the Runtime completes mutation / query / restart on the MySQL store", async () => {
    const sqlDb = new Database(":memory:");
    const sql = createSqlExecutorFromQueryable({
      query: (text: string) => sqlDb.query(text),
      run: (text: string, ...params) => sqlDb.run(text, ...(params as never[])),
    });
    const modules = {
      docs: {
        add: mutation({
          args: {
            text: v.string(),
            channel: v.string(),
            embedding: v.array(v.number()),
          },
          handler: async (ctx: any, args: any) => ctx.db.insert("docs", args),
        }),
        list: query({
          args: {},
          handler: async (ctx: any) => ctx.db.query("docs").collect(),
        }),
      },
    };
    const client = createFakeMysql();
    const runtime = new Runtime({
      docStore: mysqlStore(),
      sql,
      schema: readSchema(rawSchema),
      modules,
      mysql: { client },
    });
    await runtime.loadBackends();
    await runtime.runPublicMutation("docs:add", {
      text: "hello mysql runtime",
      channel: "general",
      embedding: [1, 0, 0],
    });
    const before = (await runtime.runPublicQuery("docs:list", {})).result as unknown[];
    expect(before).toHaveLength(1);

    const restarted = new Runtime({
      docStore: mysqlStore(),
      sql,
      schema: readSchema(rawSchema),
      modules,
      mysql: { client },
    });
    await restarted.loadBackends();
    const after = (await restarted.runPublicQuery("docs:list", {})).result as unknown[];
    expect(after).toHaveLength(1);
    sqlDb.close();
  });

  test("update / delete / history persistence", async () => {
    const client = createFakeMysql();
    const store = createMysqlDocumentStore(readSchema(rawSchema), client);
    await store.load();
    const [id] = await insertDocs(store, [
      { text: "before", channel: "general", embedding: [1, 0, 0] },
    ]);
    await store.flush();
    const table = store.getTable("docs");
    const update = new D1AsyncTransaction(
      store as unknown as ConstructorParameters<typeof D1AsyncTransaction>[0],
      store.nextCommitTs(),
    );
    await update.patch("docs", id!, { text: "after" });
    await update.commit();
    expect(await store.getAsync(table, id!)).toMatchObject({ text: "after" });

    const remove = new D1AsyncTransaction(
      store as unknown as ConstructorParameters<typeof D1AsyncTransaction>[0],
      store.nextCommitTs(),
    );
    await remove.delete("docs", id!);
    await remove.commit();
    expect(await store.getAsync(table, id!)).toBeNull();
    expect(store.countHistory()).toBeGreaterThan(0);
  });
});
