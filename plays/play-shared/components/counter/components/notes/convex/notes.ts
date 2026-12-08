import { v } from "convex/values";
import { mutation, query } from "@vultro/core";

/**
 * Nested component functions.
 *
 * Called through `componentPath: "counter.notes"`; `ctx.db` only sees the
 * sub-component's own `notes` table and is blind to the app's / parent
 * component's `items` table.
 */
export const add = mutation({
  args: { body: v.string() },
  handler: async (ctx: any, args: { body: string }) =>
    ctx.db.insert("notes", { body: args.body }),
});

export const list = query({
  args: {},
  handler: async (ctx: any) => ctx.db.query("notes").collect(),
});

export const clear = mutation({
  args: {},
  handler: async (ctx: any) => {
    const notes = await ctx.db.query("notes").collect();
    for (const note of notes) await ctx.db.delete(note._id);
  },
});
