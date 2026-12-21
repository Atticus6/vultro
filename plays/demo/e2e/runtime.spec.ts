/** 同一个 Demo 用例对照 Bun、Node.js 和本地 Cloudflare Workers。 */
import { randomUUID } from "node:crypto";
import type { APIRequestContext } from "@playwright/test";
import { expect, test } from "./runtime";

/** 通过正式 HTTP 协议调用已部署的 Convex 函数。 */
async function invoke(
  request: APIRequestContext,
  backend: string,
  kind: "query" | "mutation",
  path: string,
  args = {},
) {
  const response = await request.post(`${backend}/api/${kind}`, {
    data: { path, args },
  });
  const body = await response.json();
  if (!response.ok() || body.status !== "success")
    throw new Error(`${path}: ${JSON.stringify(body)}`);
  return body.value;
}

test("两个浏览器会话实时同步新增、勾选和删除", async ({
  browser,
  page,
  deployment,
}) => {
  const otherContext = await browser.newContext();
  try {
    const other = await otherContext.newPage();
    await Promise.all([
      page.goto(deployment.frontend),
      other.goto(deployment.frontend),
    ]);
    await expect(page.getByText("实时连接", { exact: true })).toBeVisible();
    await expect(other.getByText("实时连接", { exact: true })).toBeVisible();

    const label = `运行时测试 ${randomUUID()}`;
    await page.getByRole("textbox", { name: "新的待办" }).fill(label);
    await page.getByRole("button", { name: "添加", exact: true }).click();
    const remote = other.getByRole("checkbox", { name: `切换 ${label}` });
    await expect(remote).toBeVisible();
    // 受控复选框要等服务器返回；click 后分别等待发起侧和订阅侧收敛。
    await remote.click();
    await expect(remote).toBeChecked();
    await expect(
      page.getByRole("checkbox", { name: `切换 ${label}` }),
    ).toBeChecked();
    await page.getByRole("button", { name: `删除 ${label}` }).click();
    await expect(remote).toHaveCount(0);
  } finally {
    await otherContext.close();
  }
});

test("官方 Workflow 执行完成，HTTP action 可读到对应汇总", async ({
  request,
  deployment,
}) => {
  const { backend } = deployment;
  const id = await invoke(request, backend, "mutation", "workflow:start");
  await expect
    .poll(() => invoke(request, backend, "query", "workflow:status", { id }), {
      timeout: 12_000,
    })
    .toMatchObject({ type: "completed", result: expect.any(String) });
  const status = await invoke(request, backend, "query", "workflow:status", {
    id,
  });
  const summaries = await request.get(`${backend}/_http/demo/workflows`);
  expect(summaries.ok()).toBe(true);
  expect(await summaries.json()).toContainEqual(
    expect.objectContaining({ _id: status.result, source: "manual" }),
  );
});
