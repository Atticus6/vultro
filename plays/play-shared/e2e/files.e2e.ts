import { expect, test } from "@playwright/test";
import { resetFiles, waitForAppReady } from "./helpers";

/**
 * End-to-end tests for the file management page.
 *
 * Covers the whole `ctx.storage` chain:
 * 1. pick a file -> `generateUploadUrl` -> POST the bytes -> `saveFile`;
 * 2. edit the title / description;
 * 3. replace file content (new bytes, same title);
 * 4. delete a single file and clear all files.
 *
 * Files are supplied through Playwright's `filechooser` event, which exercises
 * the page's real "choose file" button and hidden `<input type="file">` instead of
 * calling the backend directly.
 */
test.describe("File management", () => {
  test.beforeEach(async ({ baseURL }) => {
    await resetFiles(baseURL!);
  });

  test("upload, edit, replace, and delete", async ({ page }) => {
    await page.goto("/");
    await waitForAppReady(page);
    await page.getByRole("tab", { name: "Files" }).click();
    await expect(
      page.getByText("No files yet — upload one to get started."),
    ).toBeVisible();

    // Upload: the original file name is used when no title is given
    const createChooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Choose a file and upload" }).click();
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

    // Edit the title and description
    await page.getByRole("button", { name: "Edit" }).click();
    await page.getByRole("textbox", { name: "Edit file title" }).fill("renamed.txt");
    await page
      .getByRole("textbox", { name: "Edit file description" })
      .fill("Updated description");
    await page.getByRole("button", { name: "Save" }).click();

    await expect(page.getByText("renamed.txt")).toBeVisible();
    await expect(page.getByText("Updated description")).toBeVisible();
    await expect(page.getByText("hello.txt")).toBeHidden();

    // Replace content: the title stays, the byte size grows from 5 B to 11 B
    const replaceChooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Replace content" }).click();
    await (
      await replaceChooser
    ).setFiles({
      name: "bigger.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("hello world"),
    });

    const renamedRow = page.getByRole("listitem").filter({ hasText: "renamed.txt" });
    await expect(renamedRow.getByText("11 B")).toBeVisible();

    // Delete
    await page.getByRole("button", { name: "Delete" }).click();
    await expect(
      page.getByText("No files yet — upload one to get started."),
    ).toBeVisible();
  });

  test("custom title / description, then clear all files", async ({ page }) => {
    await page.goto("/");
    await waitForAppReady(page);
    await page.getByRole("tab", { name: "Files" }).click();

    // Fill in a title and description before uploading to verify the create form
    // fields are written to the files table.
    await page.getByRole("textbox", { name: "File title" }).fill("Custom title");
    await page
      .getByRole("textbox", { name: "File description" })
      .fill("This is a description");

    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Choose a file and upload" }).click();
    await (
      await chooser
    ).setFiles({
      name: "a.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("a"),
    });

    await expect(page.getByText("Custom title")).toBeVisible();
    await expect(page.getByText("This is a description")).toBeVisible();

    await page.getByRole("button", { name: "Clear all" }).click();
    await expect(
      page.getByText("No files yet — upload one to get started."),
    ).toBeVisible();
  });
});
