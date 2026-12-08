import { ConvexError, v } from "convex/values";
import { mutation, query } from "./_generated/server";

/**
 * Convex functions for the Todo List.
 *
 * Uses the most typical Convex APIs on purpose:
 * - `query` reads the database;
 * - `mutation` writes atomically;
 * - `ctx.db.insert / patch / delete` manipulate documents;
 * - `v.id("todos")` validates the target table at the argument level.
 *
 * The React side subscribes to list changes through `useQuery(api.todos.list)`.
 */

/** List every todo, newest first. Sorted with the `by_createdAt` index. */
export const list = query({
  args: {},
  handler: async (ctx) => {
    return ctx.db.query("todos").withIndex("by_createdAt").order("desc").take(200);
  },
});

/** Add a todo. */
export const add = mutation({
  args: { text: v.string() },
  handler: async (ctx, args) => {
    const text = args.text.trim();
    if (text.length === 0) {
      throw new ConvexError({ code: "EMPTY_TEXT", message: "Todo text cannot be empty" });
    }
    if (text.length > 500) {
      throw new ConvexError({
        code: "TEXT_TOO_LONG",
        message: "Todo text cannot exceed 500 characters",
      });
    }
    return ctx.db.insert("todos", {
      text,
      completed: false,
      createdAt: Date.now(),
    });
  },
});

/** Toggle the completed state. */
export const toggle = mutation({
  args: { id: v.id("todos") },
  handler: async (ctx, args) => {
    const todo = await ctx.db.get(args.id);
    if (!todo) {
      throw new ConvexError({ code: "NOT_FOUND", message: "Todo not found" });
    }
    await ctx.db.patch(args.id, { completed: !todo.completed });
    return null;
  },
});

/** Update the todo text. */
export const updateText = mutation({
  args: { id: v.id("todos"), text: v.string() },
  handler: async (ctx, args) => {
    const todo = await ctx.db.get(args.id);
    if (!todo) {
      throw new ConvexError({ code: "NOT_FOUND", message: "Todo not found" });
    }
    const text = args.text.trim();
    if (text.length === 0) {
      throw new ConvexError({ code: "EMPTY_TEXT", message: "Todo text cannot be empty" });
    }
    await ctx.db.patch(args.id, { text });
    return null;
  },
});

/** Delete a todo. */
export const remove = mutation({
  args: { id: v.id("todos") },
  handler: async (ctx, args) => {
    const todo = await ctx.db.get(args.id);
    if (!todo) {
      throw new ConvexError({ code: "NOT_FOUND", message: "Todo not found" });
    }
    await ctx.db.delete(args.id);
    return null;
  },
});

/** Delete every completed todo and return how many were removed. */
export const clearCompleted = mutation({
  args: {},
  handler: async (ctx) => {
    const completed = await ctx.db
      .query("todos")
      .filter((q) => q.eq(q.field("completed"), true))
      .collect();
    for (const todo of completed) {
      await ctx.db.delete(todo._id);
    }
    return completed.length;
  },
});
