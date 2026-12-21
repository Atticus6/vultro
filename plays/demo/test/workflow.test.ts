/** 直接执行官方 Workflow 组件并确认启动、状态和汇总步骤。 */
import { expect, test } from "bun:test";
import { api } from "../convex/_generated/api";
import { demoBackend, runScheduled } from "./backend";

test("官方 Workflow 执行两个步骤并保存结果", async () => {
  await using t = await demoBackend();
  await t.mutation(api.todos.add, { text: "待处理" });
  const done = await t.mutation(api.todos.add, { text: "已处理" });
  await t.mutation(api.todos.toggle, { id: done });
  const id = await t.mutation(api.workflow.start);
  const status = await runScheduled(
    t,
    () =>
      t.query<{ type: string; result?: unknown }>(api.workflow.status, { id }),
    (state) => state.type !== "inProgress",
  );
  expect(status).toMatchObject({
    type: "completed",
    result: expect.any(String),
  });
  expect(await t.query(api.workflow.list)).toMatchObject([
    {
      _id: status.result,
      source: "manual",
      open: 1,
      completed: 1,
      truncated: false,
    },
  ]);
});

test("超过 1000 条只统计最新一批并标记截断", async () => {
  await using t = await demoBackend();
  const oldest = await t.mutation(api.todos.add, { text: "最旧的待办" });
  await t.mutation(api.todos.toggle, { id: oldest });
  // 等待下一毫秒，让最旧记录明确位于采样窗口之外。
  await Bun.sleep(5);
  await t.run((ctx) => {
    for (let i = 0; i < 999; i++)
      ctx.db.insert("todos", { text: `待办 ${i}`, completed: false });
  });
  const newest = await t.mutation(api.todos.add, { text: "最新的待办" });
  await t.mutation(api.todos.toggle, { id: newest });
  const id = await t.mutation(api.workflow.start);
  await runScheduled(
    t,
    () => t.query<{ type: string }>(api.workflow.status, { id }),
    (state) => state.type === "completed",
  );
  expect(await t.query(api.workflow.list)).toMatchObject([
    { open: 999, completed: 1, truncated: true },
  ]);
});

test("查询不存在或格式无效的 Workflow ID 返回错误", async () => {
  await using t = await demoBackend();
  await expect(t.query(api.workflow.status, { id: "unknown" })).rejects.toThrow(
    "not found",
  );
  await expect(t.query(api.workflow.status, { id: 123 })).rejects.toThrow(
    "ArgumentValidationError",
  );
});
