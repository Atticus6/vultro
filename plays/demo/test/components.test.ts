/**
 * 验证本地 Counter 组件及嵌套 Notes 子组件：
 * 递归注册、生成引用、表隔离、文件存储和组件 scheduler。
 */
import { expect, test } from "bun:test";
import { resolveFunctionReference } from "@vultro/core";
import { api, components } from "../convex/_generated/api";
import { demoBackend } from "./backend";

/** 直接调用组件函数时使用的 componentPath。 */
const counterScope = { componentPath: "counter" };
const notesScope = { componentPath: "counter.notes" };

test("convex.config.ts 中的 Counter 与嵌套 Notes 会被递归注册", async () => {
  await using t = await demoBackend();
  const targets = t.runtime
    .listComponentTargets()
    .map(({ path, registry }) => ({
      path,
      functions: [...registry.keys()].sort(),
    }));

  expect(targets).toContainEqual({
    path: "counter",
    functions: [
      "counter:add",
      "counter:clear",
      "counter:list",
      "counter:saveFile",
      "counter:schedule",
    ],
  });
  expect(targets).toContainEqual({
    path: "counter.notes",
    functions: ["notes:add", "notes:clear", "notes:list"],
  });
  expect(t.runtime.getFunction("counter:add", "counter")?.definition.kind).toBe(
    "mutation",
  );
  expect(
    t.runtime.getFunction("notes:list", "counter.notes")?.definition.kind,
  ).toBe("query");
  expect(t.runtime.getFunction("counter:add")).toBeUndefined();
});

test("生成的组件引用解析到正确路径，并可通过根 ctx 调用", async () => {
  await using t = await demoBackend();

  expect(
    resolveFunctionReference(components.counter.counter.add as never),
  ).toEqual({ path: "counter:add", componentPath: "counter" });
  expect(
    resolveFunctionReference(components.counter.notes.notes.add as never),
  ).toEqual({ path: "notes:add", componentPath: "counter.notes" });

  await expect(
    t.run((ctx) =>
      ctx.runMutation!(components.counter.counter.add as never, {
        text: "via-root-ref",
      }),
    ),
  ).resolves.toBeString();
  await expect(
    t.run((ctx) => ctx.runQuery!(components.counter.counter.list as never, {})),
  ).resolves.toMatchObject([{ text: "via-root-ref" }]);

  await expect(
    t.run((ctx) =>
      ctx.runMutation!(components.counter.notes.notes.add as never, {
        body: "nested-via-root-ref",
      }),
    ),
  ).resolves.toBeString();
  await expect(
    t.run((ctx) =>
      ctx.runQuery!(components.counter.notes.notes.list as never, {}),
    ),
  ).resolves.toMatchObject([{ body: "nested-via-root-ref" }]);

  // 同一份数据也可以直接用 componentPath 查询，证明引用路径与命名空间一致。
  expect(
    await t.runtime.runQuery("counter:list", {}, counterScope),
  ).toMatchObject([{ text: "via-root-ref" }]);
  expect(await t.runtime.runQuery("notes:list", {}, notesScope)).toMatchObject([
    { body: "nested-via-root-ref" },
  ]);
});

test("Counter / Notes / 根应用的表互相隔离，clear 只清理自身", async () => {
  await using t = await demoBackend();
  await t.mutation(api.todos.add, { text: "root-todo" });

  const firstItem = (
    await t.runtime.runMutation(
      "counter:add",
      { text: "counter-a" },
      counterScope,
    )
  ).value as string;
  await t.runtime.runMutation(
    "counter:add",
    { text: "counter-b" },
    counterScope,
  );
  const noteId = (
    await t.runtime.runMutation(
      "notes:add",
      { body: "nested-note" },
      notesScope,
    )
  ).value as string;

  const rows = (await t.db
    .prepare("SELECT doc_id, table_name FROM _convex_documents")
    .all()) as Array<{ doc_id: string; table_name: string }>;
  const tableOf = (id: string) =>
    rows.find((row) => row.doc_id === id)?.table_name;
  expect(tableOf(firstItem)).toBe("counter/items");
  expect(tableOf(noteId)).toBe("counter/notes/notes");
  expect(new Set(rows.map((row) => row.table_name))).toEqual(
    new Set(["counter/items", "counter/notes/notes", "todos"]),
  );

  await t.runtime.runMutation("counter:clear", {}, counterScope);
  expect(await t.runtime.runQuery("counter:list", {}, counterScope)).toEqual(
    [],
  );
  expect(await t.runtime.runQuery("notes:list", {}, notesScope)).toMatchObject([
    { body: "nested-note" },
  ]);
  expect(await t.query(api.todos.list)).toMatchObject([{ text: "root-todo" }]);

  await t.runtime.runMutation("notes:clear", {}, notesScope);
  expect(await t.runtime.runQuery("notes:list", {}, notesScope)).toEqual([]);

  // 函数只存在于各自组件命名空间，错误路径不会跨组件命中。
  await expect(
    t.runtime.runQuery("counter:list", {}, notesScope),
  ).rejects.toThrow(/not registered/);
  await expect(
    t.runtime.runQuery("counter:list", {}, { componentPath: "missing" }),
  ).rejects.toThrow(/not mounted/);
});

test("组件参数校验和返回的存储 ID 正常生效", async () => {
  await using t = await demoBackend();

  await expect(
    t.runtime.runMutation("counter:add", { text: 123 }, counterScope),
  ).rejects.toThrow(/expected string/);
  await expect(
    t.runtime.runMutation("notes:add", { body: null }, notesScope),
  ).rejects.toThrow(/expected string/);
  expect(await t.runtime.runQuery("counter:list", {}, counterScope)).toEqual(
    [],
  );
  expect(await t.runtime.runQuery("notes:list", {}, notesScope)).toEqual([]);

  const storageId = (
    await t.runtime.runMutation(
      "counter:saveFile",
      { content: "component-file-content" },
      counterScope,
    )
  ).value as string;
  expect(typeof storageId).toBe("string");
  expect(storageId.length).toBeGreaterThan(0);
  const blob = await t.runtime.storage.get(storageId);
  expect(blob).not.toBeNull();
  expect(await blob!.text()).toBe("component-file-content");
  expect(await t.runtime.storage.getUrl(storageId)).toBe(
    `/convex/_storage/file/${storageId}`,
  );
});

test("组件 ctx.scheduler 写入 counter 命名空间，到期后执行组件 mutation", async () => {
  await using t = await demoBackend({ timer: { schedule() {}, clear() {} } });

  const jobId = (
    await t.runtime.runMutation(
      "counter:schedule",
      { text: "delayed-item", delayMs: 60_000 },
      counterScope,
    )
  ).value as string;
  expect(typeof jobId).toBe("string");

  const job = (await t.db
    .prepare(
      "SELECT id, path, kind, component_path, status, args FROM _convex_jobs WHERE id = ?",
    )
    .bind(jobId)
    .get()) as {
    id: string;
    path: string;
    kind: string;
    component_path: string;
    status: string;
    args: string;
  };
  expect(job).toMatchObject({
    id: jobId,
    path: "counter:add",
    kind: "mutation",
    component_path: "counter",
    status: "pending",
  });
  expect(JSON.parse(job.args)).toEqual({ text: "delayed-item" });

  // 手动推进持久化任务，验证 scheduler 最终落回 Counter 组件命名空间。
  await t.db
    .prepare("UPDATE _convex_jobs SET run_at = 0 WHERE id = ?")
    .bind(jobId)
    .run();
  await t.runtime.runDueJobs();

  const finished = (await t.db
    .prepare("SELECT status, error FROM _convex_jobs WHERE id = ?")
    .bind(jobId)
    .get()) as { status: string; error: string | null };
  expect(finished).toEqual({ status: "success", error: null });
  expect(
    await t.runtime.runQuery("counter:list", {}, counterScope),
  ).toMatchObject([{ text: "delayed-item" }]);
  expect(await t.runtime.runQuery("notes:list", {}, notesScope)).toEqual([]);
});
