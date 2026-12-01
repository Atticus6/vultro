import { makeFunctionReference } from "@vultro/core";
import { ConvexError, v } from "convex/values";
import { action, internalMutation, internalQuery, mutation } from "./_generated/server";

/**
 * 端到端测试与运维辅助函数。
 *
 * 这些函数同时展示了 public / internal 两种可见性：
 * - `clear` 可以从客户端调用；
 * - `secret` 只能被其他 Convex 函数通过 `ctx.runQuery(internal.e2e.secret)`
 *   调用，公开 HTTP API 会拒绝它。
 */

/** 清空所有消息，返回删除数量（方便 e2e 测试重复运行）。 */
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

/** 清空所有 todo，方便 e2e 测试重复运行。 */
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

/** 内部 query：公开 API 不可见。 */
export const secret = internalQuery({
  args: {},
  handler: async (ctx) => ctx.db.query("messages").collect(),
});

/** 内部 mutation：演示一次提交中插入多条文档。 */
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
 * Action：可以执行副作用代码，并通过 `ctx.runMutation` 触发事务。
 * 这里用 `makeFunctionReference` 手工构造函数引用；它和
 * `api.messages.send` 在运行时是等价的（都带 Symbol.for("functionName")）。
 */
export const sendFromAction = action({
  args: { body: v.string() },
  handler: async (ctx, args) => {
    return ctx.runMutation(makeFunctionReference("messages:send"), { body: args.body });
  },
});

/** 抛出结构化 ConvexError，用于验证 errorData 能穿过 HTTP/WS 协议。 */
export const explode = mutation({
  args: {},
  handler: async () => {
    throw new ConvexError({ code: "EXPECTED_FAILURE", message: "这是预期的测试错误" });
  },
});
