import { mutation, query } from "./_generated/server";
import { v } from "convex/values";

/**
 * Send a message.
 *
 * `args` is inferred from `v.string()` as `{ body: string }` and `ctx` is a
 * `GenericMutationCtx<DataModel>`, so `ctx.db.insert("messages", ...)` validates
 * the table name and document fields; the return type is `Promise<Id<"messages">>`.
 */
export const send = mutation({
  args: { body: v.string() },
  handler: async (ctx, args) => {
    return ctx.db.insert("messages", { body: args.body });
  },
});

/**
 * List the 50 most recent messages (newest first).
 *
 * The value returned by `ctx.db.query("messages")` carries the table name and
 * document type, and `.order("desc").take(50)` resolves to
 * `Promise<Doc<"messages">[]>`.
 */
export const list = query({
  args: {},
  handler: async (ctx) => {
    return ctx.db.query("messages").order("desc").take(50);
  },
});

/**
 * Full-text search over messages.
 *
 * Uses the `search_body` search index declared in the schema; `author` can be
 * used for an equality filter when it is part of filterFields. Results come back
 * ordered by relevance.
 */
export const search = query({
  args: { term: v.string(), author: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const builder = ctx.db.query("messages").withSearchIndex("search_body", (q) => {
      const searched = q.search("body", args.term);
      return args.author !== undefined ? searched.eq("author", args.author) : searched;
    });
    return builder.take(50);
  },
});
