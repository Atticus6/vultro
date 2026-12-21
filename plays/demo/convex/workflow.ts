/** 官方 Workflow 组件示例：读取待办，再持久化一条汇总。 */
import {
  WorkflowManager,
  vWorkflowId,
  type WorkflowId,
} from "@convex-dev/workflow";
import { v } from "convex/values";
import { components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  mutation,
  query,
} from "./_generated/server";

const workflow = new WorkflowManager(components.workflow);
const source = v.union(v.literal("manual"), v.literal("cron"));
const counts = v.object({
  open: v.number(),
  completed: v.number(),
  truncated: v.boolean(),
});

/** 查询和写入都是具名 workflow step，由官方组件管理执行记录。 */
export const summarizeTodos = workflow
  .define({ args: { source }, returns: v.id("todoSummaries") })
  .handler(async (step, { source }): Promise<Id<"todoSummaries">> => {
    const report = await step.runQuery(internal.workflow.countTodos, {});
    return await step.runMutation(internal.workflow.saveSummary, {
      source,
      report,
    });
  });

/** 手动运行并获得官方 Workflow ID。 */
export const start = mutation({
  args: {},
  handler: async (ctx): Promise<WorkflowId> =>
    workflow.start(ctx, internal.workflow.summarizeTodos, { source: "manual" }),
});

/** 由 cron 调用，与手动启动共用同一个工作流。 */
export const startScheduled = internalMutation({
  args: {},
  handler: async (ctx): Promise<WorkflowId> =>
    workflow.start(ctx, internal.workflow.summarizeTodos, { source: "cron" }),
});

/** 查询官方组件记录的运行状态，可由客户端实时订阅。 */
export const status = query({
  args: { id: vWorkflowId },
  handler: (ctx, { id }) => workflow.status(ctx, id),
});

/** 只统计最新 1000 条，数据被截断时在结果中标记。 */
export const countTodos = internalQuery({
  args: {},
  returns: counts,
  handler: async (ctx) => {
    const sampleSize = 1000;
    const todos = await ctx.db
      .query("todos")
      .order("desc")
      .take(sampleSize + 1);
    const sample = todos.slice(0, sampleSize);
    const completed = sample.filter((todo) => todo.completed).length;
    return {
      open: sample.length - completed,
      completed,
      truncated: todos.length > sampleSize,
    };
  },
});

/** 保存工作流产生的摘要。 */
export const saveSummary = internalMutation({
  args: { source, report: counts },
  returns: v.id("todoSummaries"),
  handler: (ctx, { source, report }) =>
    ctx.db.insert("todoSummaries", { source, ...report }),
});

/** 查看最近的待办汇总。 */
export const list = query({
  args: {},
  handler: (ctx) => ctx.db.query("todoSummaries").order("desc").take(20),
});
