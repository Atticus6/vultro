import { mutation, query } from "./_generated/server";
import { v } from "convex/values";

/** List todos by creation time, newest first. */
export const list = query({
  args: {},
  handler: async (ctx) => {
    return ctx.db
      .query("todos")
      .withIndex("by_createdAt")
      .order("desc")
      .take(100);
  },
});

/** Add a todo. */
export const add = mutation({
  args: { text: v.string() },
  handler: async (ctx, args) => {
    const text = args.text.trim();
    if (!text) throw new Error("Todo text is required");
    return ctx.db.insert("todos", {
      text,
      completed: false,
      createdAt: Date.now(),
    });
  },
});

/** Toggle the stored state or explicitly set the target state. */
export const toggle = mutation({
  args: { id: v.id("todos"), completed: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const todo = await ctx.db.get(args.id);
    if (!todo) throw new Error("Todo not found");
    await ctx.db.patch(args.id, { completed: args.completed ?? !todo.completed });
  },
});

/** Delete a todo. */
export const remove = mutation({
  args: { id: v.id("todos") },
  handler: async (ctx, args) => {
    await ctx.db.delete(args.id);
  },
});
