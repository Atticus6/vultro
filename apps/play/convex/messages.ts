import { mutation, query } from "./_generated/server";
import { v } from "convex/values";

/**
 * 发送一条消息。
 *
 * `args` 由 `v.string()` 推导为 `{ body: string }`，`ctx` 是
 * `GenericMutationCtx<DataModel>`，因此 `ctx.db.insert("messages", ...)`
 * 会校验表名和文档字段；返回值是 `Promise<Id<"messages">>`。
 */
export const send = mutation({
  args: { body: v.string() },
  handler: async (ctx, args) => {
    return ctx.db.insert("messages", { body: args.body });
  },
});

/**
 * 列出最近 50 条消息（按创建时间倒序）。
 *
 * `ctx.db.query("messages")` 的返回值带有表名和文档类型，
 * `.order("desc").take(50)` 最终推导为 `Promise<Doc<"messages">[]>`。
 */
export const list = query({
  args: {},
  handler: async (ctx) => {
    return ctx.db.query("messages").order("desc").take(50);
  },
});
