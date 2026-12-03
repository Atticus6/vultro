import { describe, expect, test } from "bun:test";
import { executeCustomQuery, type CustomQueryHost } from "../src/custom-query.ts";

const docs = [
  {
    _id: "1",
    _creationTime: 1,
    body: "alpha",
    author: "ada",
    score: 2,
    channel: "general",
    embedding: [1, 0],
  },
  {
    _id: "2",
    _creationTime: 2,
    body: "beta",
    author: "bob",
    score: 5,
    channel: "news",
    embedding: [0, 1],
  },
  {
    _id: "3",
    _creationTime: 3,
    body: "gamma",
    author: "ada",
    score: 9,
    channel: "general",
    embedding: [0.8, 0.2],
  },
];

const host: CustomQueryHost = {
  tableNames: ["messages"],
  indexFields: (table, index) => {
    if (table === "messages" && index === "by_author") return ["author"];
    if (table === "messages" && index === "by_score") return ["score"];
    return null;
  },
  scan: async (table) => {
    if (table !== "messages") throw new Error(`unknown table ${table}`);
    return docs;
  },
  get: async (id) => docs.find((doc) => doc._id === id) ?? null,
  search: async (table, index, field, term, filters) => {
    if (table !== "messages" || index !== "search_body") return [];
    return docs.filter(
      (doc) =>
        String(doc[field as keyof (typeof docs)[number]])
          .toLowerCase()
          .includes(term.toLowerCase()) &&
        filters.every(
          (filter) => doc[filter.field as keyof (typeof docs)[number]] === filter.value,
        ),
    );
  },
  vectorSearch: async (table, index, vector, limit, filters) => {
    if (table !== "messages" || index !== "by_embedding") return [];
    return docs
      .filter((doc) =>
        filters.every(
          (filter) =>
            filter.field === undefined ||
            doc[filter.field as keyof (typeof docs)[number]] === filter.value,
        ),
      )
      .map((doc) => {
        const candidate = doc.embedding as number[];
        const dot = candidate[0]! * vector[0]! + candidate[1]! * vector[1]!;
        const norm = Math.hypot(...candidate) * Math.hypot(...vector);
        return { _id: doc._id, _score: norm === 0 ? 0 : dot / norm };
      })
      .sort((left, right) => right._score - left._score)
      .slice(0, limit);
  },
  storageGet: async (id) =>
    id === "file1" ? new TextEncoder().encode("stored bytes") : null,
  storageGetUrl: async (id) => (id === "file1" ? "https://files.example/file1" : null),
  storageGetMetadata: async (id) =>
    id === "file1" ? { size: 12, contentType: "text/plain" } : null,
};

describe("Custom query QuickJS 执行器", () => {
  test("执行任意 query body、数组操作和 await", async () => {
    const result = await executeCustomQuery(
      `export default query({
        handler: async (ctx) => {
          const rows = await ctx.db.query("messages").collect();
          return rows
            .filter((row) => row.score > 2)
            .map((row) => row.body.toUpperCase())
            .join(",");
        },
      });`,
      host,
    );
    expect(result.value).toBe("BETA,GAMMA");
  });

  test("支持 ctx.db.get、withIndex、filter、take 和 order", async () => {
    const result = await executeCustomQuery(
      `export default query({
        handler: async (ctx) => {
          const one = await ctx.db.get("2");
          const queued = await ctx.db
            .query("messages")
            .withIndex("by_author", (q) => q.eq("author", "ada"))
            .filter((q) => q.gte(q.field("score"), 5))
            .order("desc")
            .take(2);
          const paged = await ctx.db
            .query("messages")
            .withIndex("by_score")
            .order("desc")
            .paginate({ numItems: 2, cursor: "0" });
          return { one: one.body, queued: queued.map((row) => row.body), paged };
        },
      });`,
      host,
    );
    expect(result.value).toEqual({
      one: "beta",
      queued: ["gamma"],
      paged: {
        page: [docs[2], docs[1]],
        isDone: false,
        continueCursor: "2",
      },
    });
  });

  test("支持 search index、vector search 和 ctx.storage 只读 API", async () => {
    const result = await executeCustomQuery(
      `export default query({
        handler: async (ctx) => {
          const found = await ctx.db
            .query("messages")
            .withSearchIndex("search_body", (q) =>
              q.search("body", "alpha").eq("author", "ada"),
            )
            .collect();
          const vector = await ctx.vectorSearch("messages", "by_embedding", {
            vector: [1, 0],
            limit: 2,
            filter: (q) => q.eq("channel", "general"),
          });
          const url = await ctx.storage.getUrl("file1");
          const metadata = await ctx.storage.getMetadata("file1");
          const bytes = await ctx.storage.get("file1");
          return {
            found: found.map((doc) => doc.body),
            vector,
            url,
            metadata,
            text: await bytes.text(),
            size: bytes.size,
            type: bytes.type,
          };
        },
      });`,
      host,
    );
    expect(result.value).toEqual({
      found: ["alpha"],
      vector: [
        { _id: "1", _score: 1 },
        { _id: "3", _score: expect.any(Number) },
      ],
      url: "https://files.example/file1",
      metadata: { size: 12, contentType: "text/plain" },
      text: "stored bytes",
      size: 12,
      type: "text/plain",
    });
  });

  test("收集 console 日志并拒绝缺少 export default 的代码", async () => {
    const result = await executeCustomQuery(
      `export default query({
        handler: async () => {
          console.log("hello", { ok: true });
          return 42;
        },
      });`,
      host,
    );
    expect(result.value).toBe(42);
    expect(result.logLines).toEqual(['hello {"ok":true}']);

    await expect(executeCustomQuery(`return 1`, host)).rejects.toThrow(
      "export default query",
    );
  });
});
