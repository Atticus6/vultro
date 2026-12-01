import { ConvexError, v } from "convex/values";
import { mutation, query } from "./_generated/server";

/**
 * Todo List 的 Convex 函数。
 *
 * 这里刻意使用最典型的 Convex API：
 * - `query` 读取数据库；
 * - `mutation` 原子写入；
 * - `ctx.db.insert / patch / delete` 操作文档；
 * - `v.id("todos")` 做参数级表校验。
 *
 * React 端通过 `useQuery(api.todos.list)` 自动订阅列表变化。
 */

/** 列出全部 todo，最新的在最前面。使用 `by_createdAt` 索引排序。 */
export const list = query({
  args: {},
  handler: async (ctx) => {
    return ctx.db
      .query("todos")
      .withIndex("by_createdAt")
      .order("desc")
      .take(200);
  },
});

/** 新增一条 todo。 */
export const add = mutation({
  args: { text: v.string() },
  handler: async (ctx, args) => {
    const text = args.text.trim();
    if (text.length === 0) {
      throw new ConvexError({ code: "EMPTY_TEXT", message: "Todo 内容不能为空" });
    }
    if (text.length > 500) {
      throw new ConvexError({ code: "TEXT_TOO_LONG", message: "Todo 最多 500 个字符" });
    }
    return ctx.db.insert("todos", {
      text,
      completed: false,
      createdAt: Date.now(),
    });
  },
});

/** 切换完成状态。 */
export const toggle = mutation({
  args: { id: v.id("todos") },
  handler: async (ctx, args) => {
    const todo = await ctx.db.get(args.id);
    if (!todo) {
      throw new ConvexError({ code: "NOT_FOUND", message: "Todo 不存在" });
    }
    await ctx.db.patch(args.id, { completed: !todo.completed });
    return null;
  },
});

/** 修改 todo 文本。 */
export const updateText = mutation({
  args: { id: v.id("todos"), text: v.string() },
  handler: async (ctx, args) => {
    const todo = await ctx.db.get(args.id);
    if (!todo) {
      throw new ConvexError({ code: "NOT_FOUND", message: "Todo 不存在" });
    }
    const text = args.text.trim();
    if (text.length === 0) {
      throw new ConvexError({ code: "EMPTY_TEXT", message: "Todo 内容不能为空" });
    }
    await ctx.db.patch(args.id, { text });
    return null;
  },
});

/** 删除一条 todo。 */
export const remove = mutation({
  args: { id: v.id("todos") },
  handler: async (ctx, args) => {
    const todo = await ctx.db.get(args.id);
    if (!todo) {
      throw new ConvexError({ code: "NOT_FOUND", message: "Todo 不存在" });
    }
    await ctx.db.delete(args.id);
    return null;
  },
});

/** 清除所有已完成的 todo，返回删除数量。 */
export const clearCompleted = mutation({
  args: {},
  handler: async (ctx) => {
    const completed = await ctx.db
      .query("todos")
      .filter((q: any) => q.eq(q.field("completed"), true))
      .collect();
    for (const todo of completed) {
      await ctx.db.delete(todo._id);
    }
    return completed.length;
  },
});
