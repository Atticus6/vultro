import { v } from "convex/values";
import { mutation, query } from "@vultro/core";

/**
 * 嵌套组件函数。
 *
 * 通过 `componentPath: "counter.notes"` 调用；`ctx.db` 只看到子组件自己的
 * `notes` 表，和 app / 父组件的 `items` 表互不可见。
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
