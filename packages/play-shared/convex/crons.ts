import { v } from "convex/values";
import { api } from "./_generated/api";
import { cronJobs } from "convex/server";

/**
 * 周期任务示例。
 *
 * `cronJobs()` 与 Convex 官方 API 一致；Vultro 会在 Runtime 启动时把这里的
 * 声明同步到 `_vultro_crons`，由 Durable Object alarm 在到点时执行。
 *
 * 这里每天 UTC 0 点清理已完成 todo；Dashboard 的「计划任务」页可以看到
 * 下一次 / 上一次执行时间。
 */
const crons = cronJobs();

crons.daily(
  "clear completed todos",
  { hourUTC: 0, minuteUTC: 0 },
  api.todos.clearCompleted,
);

export default crons;
