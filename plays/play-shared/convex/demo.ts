import { v } from "convex/values";
import { makeFunctionReference } from "convex/server";
import { action, mutation } from "./_generated/server";

/**
 * ============================================================================
 * ctx.storage / ctx.scheduler examples
 * ============================================================================
 *
 * Both capabilities also have pages in the dashboard:
 *
 * - `saveText` stores a file with `ctx.storage.store`; the file shows up on the
 *   "Files" page;
 * - `scheduleTodo` schedules `todos:add` with `ctx.scheduler.runAfter`; the job
 *   shows up on the "Scheduled jobs" page, where it can be run immediately;
 * - `readText` reads the file content back with `ctx.storage.get`.
 *
 * The code sticks to the standard Convex API, so the frontend and CLI codegen
 * need no knowledge of Vultro's implementation.
 */

/** Store a piece of text in file storage; returns the storageId and download URL. */
export const saveText = action({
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
 * Read file content back to verify ctx.storage.get works.
 *
 * Convex's `StorageReader` (query/mutation) only exposes getUrl / getMetadata;
 * `get` belongs to the StorageActionWriter available in actions, hence the
 * action here.
 */
export const readText = action({
  args: { storageId: v.string() },
  handler: async (ctx, args): Promise<string | null> => {
    const blob = await ctx.storage.get(args.storageId);
    return blob ? await blob.text() : null;
  },
});

/**
 * Demonstrate console log capture.
 *
 * After a call, the official dashboard's Logs page shows the LOG / WARN / ERROR
 * lines plus this call's usageStats (duration, documents read/written, bytes
 * returned).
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
 * Add a todo after a delay.
 *
 * `api.todos.add` is a standard Convex function reference; the scheduler runs it
 * after delayMs.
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
