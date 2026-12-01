import { v } from "convex/values";
import { makeFunctionReference } from "convex/server";
import { action, mutation } from "./_generated/server";

/**
 * ============================================================================
 * ctx.storage / ctx.scheduler 示例
 * ============================================================================
 *
 * 这两个能力在 Dashboard 里也有对应页面：
 *
 * - `saveText` 用 `ctx.storage.store` 保存文件，文件会出现在「文件」页；
 * - `scheduleTodo` 用 `ctx.scheduler.runAfter` 延迟调用 `todos:add`，
 *   任务会出现在「计划任务」页，可以直接在页面上「立即执行」；
 * - `readText` 用 `ctx.storage.get` 读回文件内容。
 *
 * 写法保持标准 Convex API，前端和 CLI codegen 不需要感知 Vultro 的实现。
 */

/** 保存一段文本到文件存储，返回 storageId 和下载 URL。 */
export const saveText = mutation({
  args: { content: v.string() },
  handler: async (ctx, args) => {
    const storageId = await ctx.storage.store(
      new Blob([args.content], { type: "text/plain;charset=utf-8" }),
    );
    return {
      storageId,
      url: await ctx.storage.getUrl(storageId),
    };
  },
});

/**
 * 读取文件内容，验证 ctx.storage.get 可用。
 *
 * Convex 的 `StorageReader`（query/mutation）只有 getUrl / getMetadata；
 * `get` 属于 action 的 StorageActionWriter，所以这里用 action。
 */
export const readText = action({
  args: { storageId: v.string() },
  handler: async (ctx, args): Promise<string | null> => {
    const blob = await ctx.storage.get(args.storageId);
    return blob ? await blob.text() : null;
  },
});

/**
 * 演示 console 日志捕获。
 *
 * 调用后官方 dashboard 的 Logs 页会看到 LOG / WARN / ERROR 三行，以及本次
 * 调用的 usageStats（耗时、读写文档数、返回字节数）。
 */
export const logDemo = mutation({
  args: { message: v.string() },
  handler: async (_ctx, args) => {
    console.log("demo log", args.message, { source: "play" });
    console.warn("demo warning", args.message);
    console.error("demo error line", args.message);
    return `logged: ${args.message}`;
  },
});

/**
 * 延迟添加一条 todo。
 *
 * `api.todos.add` 是标准 Convex 函数引用；调度器会在 delayMs 之后执行它。
 */
export const scheduleTodo = mutation({
  args: { text: v.string(), delayMs: v.number() },
  handler: async (ctx, args): Promise<string> => {
    return ctx.scheduler.runAfter(
      args.delayMs,
      makeFunctionReference<"mutation">("todos:add"),
      { text: args.text },
    );
  },
});
