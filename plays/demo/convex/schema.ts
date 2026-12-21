/** Demo 数据表：保留公开待办，另存工作流汇总和 Auth 用户。 */
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  todos: defineTable({
    text: v.string(),
    completed: v.boolean(),
  }).index("by_completed", ["completed"]),
  users: defineTable({}),
  todoSummaries: defineTable({
    source: v.union(v.literal("manual"), v.literal("cron")),
    open: v.number(),
    completed: v.number(),
    truncated: v.boolean(),
  }),
});
