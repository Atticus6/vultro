import { v } from "convex/values";
import { mutation, query } from "@vultro/core";

/**
 * Functions of the Counter component.
 *
 * They are referenced through `components.counter.counter.*`; the runtime maps
 * table names to `counter/items`, and storage / scheduler also use the
 * component's own namespace.
 */
export const add = mutation({
  args: { text: v.string() },
  handler: async (ctx: any, args: { text: string }) =>
    ctx.db.insert("items", { text: args.text }),
});

export const list = query({
  args: {},
  handler: async (ctx: any) => ctx.db.query("items").collect(),
});

export const clear = mutation({
  args: {},
  handler: async (ctx: any) => {
    const items = await ctx.db.query("items").collect();
    for (const item of items) await ctx.db.delete(item._id);
  },
});

/** The component's own file storage. */
export const saveFile = mutation({
  args: { content: v.string() },
  handler: async (ctx: any, args: { content: string }) =>
    ctx.storage.store(new Blob([args.content], { type: "text/plain" })),
});

/** The component's own scheduled jobs. */
export const schedule = mutation({
  args: { text: v.string(), delayMs: v.number() },
  handler: async (ctx: any, args: { text: string; delayMs: number }) =>
    ctx.scheduler.runAfter(args.delayMs, "counter:add" as never, {
      text: args.text,
    }),
});
