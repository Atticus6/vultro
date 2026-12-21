/** 每小时的第 0 分钟（UTC）启动一次待办汇总。 */
import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();
crons.hourly(
  "summarize-todos",
  { minuteUTC: 0 },
  internal.workflow.startScheduled,
);
export default crons;
