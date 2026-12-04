import { expect, test } from "@playwright/test";
import { resetTodos, waitForAppReady } from "./helpers";

/**
 * Todo List 页面端到端测试。
 *
 * 覆盖用户最常走的路径：
 * 1. 新增 → 完成 → 过滤 → 删除；
 * 2. 空输入不能提交；
 * 3. 清除已完成；
 * 4. 两个页面通过 WebSocket 实时同步。
 *
 * 每个测试前通过 HTTP API 清空 todo，避免共享 deployment 的数据干扰断言。
 */
test.describe("Todo List", () => {
  test.beforeEach(async ({ baseURL }) => {
    await resetTodos(baseURL!);
  });

  test("新增、完成、过滤和删除", async ({ page }) => {
    await page.goto("/");
    await waitForAppReady(page);

    // 页面基本结构
    await expect(page.getByRole("heading", { name: /把今天要做的事/ })).toBeVisible();
    await expect(page.getByText("0 条 todo")).toBeVisible();

    // 新增：回车提交
    const input = page.getByRole("textbox", { name: "新建 todo" });
    await input.fill("买牛奶");
    await input.press("Enter");

    await expect(page.getByText("买牛奶")).toBeVisible();
    await expect(page.getByText("1 待完成")).toBeVisible();
    await expect(page.getByText("1 条 todo")).toBeVisible();

    // 完成：复选框 + 计数 + 删除线
    await page.getByRole("checkbox", { name: "标记为已完成" }).click();
    await expect(page.getByText("0 待完成")).toBeVisible();
    await expect(page.getByText("1 已完成")).toBeVisible();
    await expect(page.getByText("买牛奶")).toHaveClass(/line-through/);

    // 过滤：进行中看不到，已完成能看到，全部恢复
    await page.getByRole("button", { name: "进行中", exact: true }).click();
    await expect(page.getByText("买牛奶")).toBeHidden();
    await page.getByRole("button", { name: "已完成", exact: true }).click();
    await expect(page.getByText("买牛奶")).toBeVisible();
    await page.getByRole("button", { name: "全部", exact: true }).click();
    await expect(page.getByText("买牛奶")).toBeVisible();

    // 删除
    await page.getByRole("button", { name: "删除 todo" }).click();
    await expect(page.getByText("买牛奶")).toBeHidden();
    await expect(page.getByText("0 条 todo")).toBeVisible();
  });

  test("空输入和纯空格不能提交", async ({ page }) => {
    await page.goto("/");
    await waitForAppReady(page);

    const addButton = page.getByRole("button", { name: "添加", exact: true });
    await expect(addButton).toBeDisabled();

    await page.getByRole("textbox", { name: "新建 todo" }).fill("   ");
    await expect(addButton).toBeDisabled();
    await expect(page.getByText("0 条 todo")).toBeVisible();
  });

  test("清除已完成只删除完成项", async ({ page }) => {
    await page.goto("/");
    await waitForAppReady(page);

    const input = page.getByRole("textbox", { name: "新建 todo" });
    await input.fill("任务 A");
    await input.press("Enter");
    // 乐观更新期间复选框是 disabled，服务端确认后才会启用。等第一条
    // mutation 完成再输入第二条，避免 Enter 落在 submitting=true 的窗口里。
    await expect(
      page.getByRole("checkbox", { name: "标记为已完成" }).first(),
    ).toBeEnabled();
    await input.fill("任务 B");
    await input.press("Enter");
    await expect(page.getByText("2 条 todo")).toBeVisible();

    // 最新一条在最前面；完成其中一条即可。
    await page.getByRole("checkbox", { name: "标记为已完成" }).first().click();
    await expect(page.getByText("1 已完成")).toBeVisible();

    await page.getByRole("button", { name: "清除已完成" }).click();
    await expect(page.getByText("1 条 todo")).toBeVisible();
    await expect(page.getByText("0 已完成")).toBeVisible();
  });

  test("两个页面通过 WebSocket 实时同步", async ({ context }) => {
    const pageA = await context.newPage();
    const pageB = await context.newPage();

    await pageA.goto("/");
    await pageB.goto("/");
    // SSR 宿主里表单提前出现，必须等两个页面都完成水合再输入。
    await waitForAppReady(pageA);
    await waitForAppReady(pageB);
    await expect(pageB.getByRole("textbox", { name: "新建 todo" })).toBeVisible();

    await pageA.getByRole("textbox", { name: "新建 todo" }).fill("跨页面同步");
    await pageA.getByRole("textbox", { name: "新建 todo" }).press("Enter");

    // 页面 B 没有刷新，只靠 WebSocket 推送更新。
    await expect(pageB.getByText("跨页面同步")).toBeVisible();
  });
});
