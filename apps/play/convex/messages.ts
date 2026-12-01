import { mutation, query } from "./_generated/server";
import { v } from "convex/values";

export const send = mutation({
  args: { body: v.string() },
  handler: async (ctx, args) => {
    return ctx.db.insert("messages", { body: args.body });
  },
});

export const list = query({
  args: {},
  handler: async (ctx) => {
    return ctx.db.query("messages").order("desc").take(50);
  },
});
