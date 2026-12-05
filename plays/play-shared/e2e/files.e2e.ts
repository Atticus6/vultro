import { expect, test } from "@playwright/test";
import { resetFiles, waitForAppReady } from "./helpers";

/**
 * 文件管理页端到端测试。
 *
 * 覆盖 `ctx.storage` 的完整链路：
 * 1. 选择文件 → `generateUploadUrl` → POST 字节 → `saveFile`；
 * 2. 编辑标题 / 描述；
 * 3. 替换文件内容（换字节，不换标题）；
 * 4. 删除单个文件与清空全部。
 *
 * 文件通过 Playwright 的 `filechooser` 事件设置，走的是页面真实的
 * 「选择文件」按钮和隐藏 `<input type="file">`，而不是直接调用后端。
 */
test.describe("文件管理", () => {
  test.beforeEach(async ({ baseURL }) => {
    await resetFiles(baseURL!);
  });

  test("上传、编辑、替换和删除", async ({ page }) => {
    await page.goto("/");
    await waitForAppReady(page);
    await page.getByRole("tab", { name: "文件" }).click();
    await expect(page.getByText("还没有文件，先上传一个试试。")).toBeVisible();

    // 上传：不填标题时使用原始文件名
    const createChooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "选择文件并上传" }).click();
    await (
      await createChooser
    ).setFiles({
      name: "hello.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("hello"),
    });

    await expect(page.getByText("hello.txt")).toBeVisible();
    const fileRow = page.getByRole("listitem").filter({ hasText: "hello.txt" });
    await expect(fileRow.getByText("5 B")).toBeVisible();
    await expect(fileRow.getByText("text/plain")).toBeVisible();

    // 编辑标题和描述
    await page.getByRole("button", { name: "编辑" }).click();
    await page.getByRole("textbox", { name: "编辑文件名" }).fill("renamed.txt");
    await page.getByRole("textbox", { name: "编辑文件描述" }).fill("更新后的描述");
    await page.getByRole("button", { name: "保存" }).click();

    await expect(page.getByText("renamed.txt")).toBeVisible();
    await expect(page.getByText("更新后的描述")).toBeVisible();
    await expect(page.getByText("hello.txt")).toBeHidden();

    // 替换内容：标题不变，字节大小从 5 B 变成 11 B
    const replaceChooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "换内容" }).click();
    await (
      await replaceChooser
    ).setFiles({
      name: "bigger.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("hello world"),
    });

    const renamedRow = page.getByRole("listitem").filter({ hasText: "renamed.txt" });
    await expect(renamedRow.getByText("11 B")).toBeVisible();

    // 删除
    await page.getByRole("button", { name: "删除" }).click();
    await expect(page.getByText("还没有文件，先上传一个试试。")).toBeVisible();
  });

  test("自定义标题 / 描述并清空全部文件", async ({ page }) => {
    await page.goto("/");
    await waitForAppReady(page);
    await page.getByRole("tab", { name: "文件" }).click();

    // 上传前填写标题和描述，验证 create 表单字段会写进 files 表。
    await page.getByRole("textbox", { name: "文件名" }).fill("自定义标题");
    await page.getByRole("textbox", { name: "文件描述" }).fill("这是描述");

    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "选择文件并上传" }).click();
    await (
      await chooser
    ).setFiles({
      name: "a.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("a"),
    });

    await expect(page.getByText("自定义标题")).toBeVisible();
    await expect(page.getByText("这是描述")).toBeVisible();

    await page.getByRole("button", { name: "清空全部" }).click();
    await expect(page.getByText("还没有文件，先上传一个试试。")).toBeVisible();
  });
});
