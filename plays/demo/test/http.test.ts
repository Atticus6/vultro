/** 用内存后端的 HTTP handler 验证挂载前缀、响应和内部函数边界。 */
import { expect, test } from "bun:test";
import { api, internal } from "../convex/_generated/api";
import { demoBackend } from "./backend";

const base = "http://localhost/convex";

test("汇总 HTTP action 返回真实 JSON，未注册路径或方法返回 404", async () => {
  await using t = await demoBackend();
  const report = { open: 2, completed: 1, truncated: false };
  await t.mutation(internal.workflow.saveSummary, { source: "manual", report });
  const response = await t.fetch(new Request(`${base}/_http/demo/workflows`));
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(await response.json()).toEqual(await t.query(api.workflow.list));
  expect(
    (
      await t.fetch(
        new Request(`${base}/_http/demo/workflows`, { method: "POST" }),
      )
    ).status,
  ).toBe(404);
  expect(
    (await t.fetch(new Request(`${base}/_http/demo/missing`))).status,
  ).toBe(404);
});

test("HTTP 客户端不能直调内部函数或未授权的组件函数", async () => {
  await using t = await demoBackend();
  for (const [kind, path] of [
    ["query", "workflow:countTodos"],
    ["mutation", "workflow:saveSummary"],
    ["mutation", "workflow:startScheduled"],
    ["mutation", "workflow:summarizeTodos"],
    ["mutation", "users:createUser"],
  ]) {
    const response = await t.fetch(
      new Request(`${base}/api/${kind}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path, args: {} }),
      }),
    );
    expect(response.status).toBe(560);
    expect(await response.json()).toMatchObject({
      errorMessage: expect.stringContaining("internal"),
    });
  }
  const response = await t.fetch(
    new Request(`${base}/api/mutation`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        path: "public:createSession",
        componentPath: "auth",
        args: {},
      }),
    }),
  );
  expect(response.status).toBe(403);
});
