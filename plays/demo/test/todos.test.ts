/** 验证待办函数和 schema 约束，使用独立内存数据。 */
import { expect, test } from "bun:test";
import { api } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { demoBackend } from "./backend";

test("新增、修剪描述、切换两次再删除", async () => {
  await using t = await demoBackend();
  expect(await t.query(api.todos.list)).toEqual([]);
  const id = await t.mutation<Id<"todos">>(api.todos.add, {
    text: "  第一条  ",
  });
  expect(await t.query(api.todos.list)).toMatchObject([
    { _id: id, text: "第一条", completed: false },
  ]);
  for (const completed of [true, false]) {
    await t.mutation(api.todos.toggle, { id });
    expect(await t.query(api.todos.list)).toMatchObject([
      { _id: id, completed },
    ]);
  }
  await t.mutation(api.todos.remove, { id });
  expect(await t.query(api.todos.list)).toEqual([]);
  await expect(t.mutation(api.todos.toggle, { id })).rejects.toThrow(
    "Todo not found",
  );
  await expect(t.mutation(api.todos.remove, { id })).rejects.toThrow(
    "not found",
  );
});

test("列表按创建时间从新到旧排序", async () => {
  await using t = await demoBackend();
  const older = await t.mutation<Id<"todos">>(api.todos.add, {
    text: "第一条",
  });
  await Bun.sleep(5); // 创建时间按毫秒记录，确保两条记录的时间不同。
  const newer = await t.mutation<Id<"todos">>(api.todos.add, {
    text: "第二条",
  });
  const rows = await t.query<Doc<"todos">[]>(api.todos.list);
  expect(rows.map(({ _id }) => _id)).toEqual([newer, older]);
});

test("非法参数和不满足 schema 的写入不会落库", async () => {
  await using t = await demoBackend();
  await expect(t.mutation(api.todos.add, { text: " \n " })).rejects.toThrow(
    "Todo text is required",
  );
  await expect(t.mutation(api.todos.add, { text: 123 })).rejects.toThrow(
    "expected string",
  );
  await expect(t.mutation(api.todos.toggle, { id: 123 })).rejects.toThrow(
    "expected id string",
  );
  await expect(
    t.run((ctx) =>
      ctx.db.insert("todos", { text: "布尔类型无效", completed: "yes" }),
    ),
  ).rejects.toThrow("does not match the schema");
  expect(await t.query(api.todos.list)).toEqual([]);
});
