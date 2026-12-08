import { makeFunctionReference } from "@vultro/core";
import { ConvexError, v } from "convex/values";
import { action, internalMutation, internalQuery, mutation } from "./_generated/server";

/**
 * End-to-end test and operations helpers.
 *
 * These functions also show both visibilities:
 * - `clear` can be called from a client;
 * - `secret` can only be called by other Convex functions through
 *   `ctx.runQuery(internal.e2e.secret)`; the public HTTP API rejects it.
 */

/** Delete every message and return how many were removed (lets e2e tests rerun). */
export const clear = mutation({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db.query("messages").collect();
    for (const doc of all) {
      await ctx.db.delete("messages", doc._id);
    }
    return all.length;
  },
});

/** Delete every todo so e2e tests can rerun. */
export const clearTodos = mutation({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db.query("todos").collect();
    for (const todo of all) {
      await ctx.db.delete(todo._id);
    }
    return all.length;
  },
});

/** Internal query: not visible through the public API. */
export const secret = internalQuery({
  args: {},
  handler: async (ctx) => ctx.db.query("messages").collect(),
});

/** Internal mutation: inserts several documents in one commit. */
export const seed = internalMutation({
  args: { count: v.number() },
  handler: async (ctx, args) => {
    const ids: string[] = [];
    for (let index = 0; index < args.count; index++) {
      ids.push(await ctx.db.insert("messages", { body: `seed-${index}` }));
    }
    return ids;
  },
});

/**
 * Action: may run side-effect code and triggers a transaction through
 * `ctx.runMutation`. Here the function reference is built by hand with
 * `makeFunctionReference`; at runtime it is equivalent to `api.messages.send`
 * (both carry Symbol.for("functionName")).
 */
export const sendFromAction = action({
  args: { body: v.string() },
  handler: async (ctx, args) => {
    return ctx.runMutation(makeFunctionReference("messages:send"), { body: args.body });
  },
});

/** Throw a structured ConvexError to verify errorData survives the HTTP/WS protocols. */
export const explode = mutation({
  args: {},
  handler: async () => {
    throw new ConvexError({
      code: "EXPECTED_FAILURE",
      message: "This is the expected test error",
    });
  },
});
