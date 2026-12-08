import { action, mutation } from "./_generated/server";
import { v } from "convex/values";

/**
 * Insert a document with a 3-dimension vector.
 *
 * The tiny 3-dimension vector keeps the play app readable and testable; a real
 * app should use vectors produced by an embedding model.
 */
export const add = mutation({
  args: {
    text: v.string(),
    channel: v.string(),
    embedding: v.array(v.number()),
  },
  handler: async (ctx, args) => ctx.db.insert("documents", args),
});

/** Clear the example documents so E2E runs can repeat. */
export const clear = mutation({
  args: {},
  handler: async (ctx) => {
    const docs = await ctx.db.query("documents").collect();
    for (const doc of docs) await ctx.db.delete(doc._id);
    return docs.length;
  },
});

/**
 * Vector search example: returns the documents with the highest cosine similarity.
 *
 * `filter` matches Convex and uses the `q.eq("channel", value)` form.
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
