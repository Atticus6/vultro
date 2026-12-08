import { expect, test } from "@playwright/test";
import { resetTodos, waitForAppReady } from "./helpers";

/**
 * End-to-end tests for the Todo List page.
 *
 * Covers the paths users take most:
 * 1. add -> complete -> filter -> delete;
 * 2. empty input cannot submit;
 * 3. clear completed;
 * 4. two pages stay in sync over WebSocket.
 *
 * Each test clears todos through the HTTP API first so data from a shared
 * deployment cannot break the assertions.
 */
test.describe("Todo List", () => {
  test.beforeEach(async ({ baseURL }) => {
    await resetTodos(baseURL!);
  });

  test("add, complete, filter, and delete", async ({ page }) => {
    await page.goto("/");
    await waitForAppReady(page);

    // Basic page structure
    await expect(page.getByRole("heading", { name: "Todo list" })).toBeVisible();
    await expect(page.getByText("0 remaining · 0 items")).toBeVisible();

    // Add: submit with Enter
    const input = page.getByRole("textbox", { name: "New todo" });
    await input.fill("Buy milk");
    await input.press("Enter");

    await expect(page.getByText("Buy milk")).toBeVisible();
    // The console-style toolbar prints "N remaining · M item(s)" in one line.
    await expect(page.getByText("1 remaining · 1 item")).toBeVisible();

    // Complete: checkbox + counters + strikethrough
    await page.getByRole("checkbox", { name: "Mark as completed" }).click();
    await expect(page.getByText("0 remaining · 1 item")).toBeVisible();
    await expect(page.getByText("1 of 1 completed")).toBeVisible();
    await expect(page.getByText("Buy milk")).toHaveClass(/line-through/);

    // Filter: active hides it, completed shows it, all restores it
    await page.getByRole("button", { name: "Active", exact: true }).click();
    await expect(page.getByText("Buy milk")).toBeHidden();
    await page.getByRole("button", { name: "Completed", exact: true }).click();
    await expect(page.getByText("Buy milk")).toBeVisible();
    await page.getByRole("button", { name: "All", exact: true }).click();
    await expect(page.getByText("Buy milk")).toBeVisible();

    // Delete
    await page.getByRole("button", { name: "Delete todo" }).click();
    await expect(page.getByText("Buy milk")).toBeHidden();
    await expect(page.getByText("0 remaining · 0 items")).toBeVisible();
  });

  test("empty input and whitespace cannot submit", async ({ page }) => {
    await page.goto("/");
    await waitForAppReady(page);

    const addButton = page.getByRole("button", { name: "Add", exact: true });
    await expect(addButton).toBeDisabled();

    await page.getByRole("textbox", { name: "New todo" }).fill("   ");
    await expect(addButton).toBeDisabled();
    await expect(page.getByText("0 remaining · 0 items")).toBeVisible();
  });

  test("clear completed removes only completed items", async ({ page }) => {
    await page.goto("/");
    await waitForAppReady(page);

    const input = page.getByRole("textbox", { name: "New todo" });
    await input.fill("Task A");
    await input.press("Enter");
    // The checkbox stays disabled during the optimistic update and is enabled once
    // the server confirms. Wait for the first mutation before typing the second
    // item, so Enter does not land in a submitting=true window.
    await expect(
      page.getByRole("checkbox", { name: "Mark as completed" }).first(),
    ).toBeEnabled();
    await input.fill("Task B");
    await input.press("Enter");
    await expect(page.getByText("2 remaining · 2 items")).toBeVisible();

    // The newest item comes first; completing either one is enough.
    await page.getByRole("checkbox", { name: "Mark as completed" }).first().click();
    await expect(page.getByText("1 remaining · 2 items")).toBeVisible();
    await expect(page.getByText("1 of 2 completed")).toBeVisible();

    await page.getByRole("button", { name: "Clear completed" }).click();
    await expect(page.getByText("1 remaining · 1 item")).toBeVisible();
    await expect(page.getByText("No completed items")).toBeVisible();
  });

  test("two pages stay in sync over WebSocket", async ({ context }) => {
    const pageA = await context.newPage();
    const pageB = await context.newPage();

    await pageA.goto("/");
    await pageB.goto("/");
    // In SSR hosts the form appears early, so both pages must finish hydrating
    // before typing.
    await waitForAppReady(pageA);
    await waitForAppReady(pageB);
    await expect(pageB.getByRole("textbox", { name: "New todo" })).toBeVisible();

    await pageA.getByRole("textbox", { name: "New todo" }).fill("Cross-page sync");
    await pageA.getByRole("textbox", { name: "New todo" }).press("Enter");

    // Page B never reloads; the update arrives over WebSocket.
    await expect(pageB.getByText("Cross-page sync")).toBeVisible();
  });
});
