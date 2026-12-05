import { v } from "convex/values";
import { mutation, query } from "@vultro/core";

/**
 * Counter component 的函数。
 *
 * 这些函数通过 `components.counter.counter.*` 引用；运行时会把表名映射为
 * `counter/items`，storage / scheduler 也使用组件的独立命名空间。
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

/** 组件自己的文件存储。 */
export const saveFile = mutation({
  args: { content: v.string() },
  handler: async (ctx: any, args: { content: string }) =>
    ctx.storage.store(new Blob([args.content], { type: "text/plain" })),
});

/** 组件自己的计划任务。 */
export const schedule = mutation({
  args: { text: v.string(), delayMs: v.number() },
  handler: async (ctx: any, args: { text: string; delayMs: number }) =>
    ctx.scheduler.runAfter(args.delayMs, "counter:add" as never, {
      text: args.text,
    }),
});
