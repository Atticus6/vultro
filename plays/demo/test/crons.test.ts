/** 验证 cron 注册、实际到期执行以及下一次时间。 */
import { expect, test } from "bun:test";
import { api } from "../convex/_generated/api";
import type { Doc } from "../convex/_generated/dataModel";
import { demoBackend, runScheduled } from "./backend";

test("UTC 整点 cron 到期后触发官方 Workflow，并更新下次执行时间", async () => {
  await using t = await demoBackend({ timer: { schedule() {}, clear() {} } });
  const [job] = await t.runtime.listCronRows();
  expect(job).toMatchObject({
    name: "summarize-todos",
    path: "workflow:startScheduled",
    lastRun: null,
  });
  expect(new Date(job!.nextRun).getUTCMinutes()).toBe(0);
  await t.runtime.runDueJobs();
  expect(await t.query(api.workflow.list)).toEqual([]);

  // 只调整本用例的内存调度表；手动驱动 Engine 不必等待整点。
  await t.db
    .prepare("UPDATE _convex_crons SET next_run = 0 WHERE name = ?")
    .bind(job!.name)
    .run();
  const summaries = await runScheduled(
    t,
    () => t.query<Doc<"todoSummaries">[]>(api.workflow.list),
    (rows) => rows.length > 0,
  );
  expect(summaries).toMatchObject([
    { source: "cron", open: 0, completed: 0, truncated: false },
  ]);
  const [updated] = await t.runtime.listCronRows();
  expect(updated?.lastRun).not.toBeNull();
  expect(updated!.nextRun).toBeGreaterThan(Date.now());
  expect(await t.runtime.listCronRuns(job!.name)).toMatchObject([
    { status: "success" },
  ]);
});
