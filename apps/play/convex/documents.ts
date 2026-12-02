import { action, mutation } from "./_generated/server";
import { v } from "convex/values";

/**
 * 写入一条带 3 维向量的文档。
 *
 * 示例使用 3 维向量只是为了让 play 应用的代码可以直接阅读和测试；
 * 真实应用应使用 embedding 模型生成的向量。
 */
export const add = mutation({
  args: {
    text: v.string(),
    channel: v.string(),
    embedding: v.array(v.number()),
  },
  handler: async (ctx, args) => ctx.db.insert("documents", args),
});

/** 清空示例文档，保证 E2E 可以重复运行。 */
export const clear = mutation({
  args: {},
  handler: async (ctx) => {
    const docs = await ctx.db.query("documents").collect();
    for (const doc of docs) await ctx.db.delete(doc._id);
    return docs.length;
  },
});

/**
 * 向量搜索示例：返回 cosine similarity 最高的文档。
 *
 * `filter` 与 Convex 一致，使用 `q.eq("channel", value)` 形式。
 */
export const search = action({
  args: {
    vector: v.array(v.number()),
    limit: v.optional(v.number()),
    channel: v.optional(v.string()),
  },
  handler: async (ctx, args) =>
    ctx.vectorSearch("documents", "by_embedding", {
      vector: args.vector,
      limit: args.limit ?? 10,
      ...(args.channel !== undefined
        ? { filter: (q) => q.eq("channel", args.channel!) }
        : {}),
    }),
});
