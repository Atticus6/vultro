import { expect, test } from "@playwright/test";
import { resetTodos, waitForAppReady } from "../../play-shared/e2e/helpers";

/**
 * End-to-end tests for the frameworkEntry composition mode.
 *
 * Verifies how three kinds of requests are split across the same Worker (see
 * vultro.config.ts):
 * - `<prefix>/**` (/v1) → the Vultro runtime (Convex API / sync / system
 *   endpoints);
 * - all other page paths → TanStack Start (SSR + client hydration);
 * - static assets → Cloudflare Assets (assets-first, never through the Worker).
 */
test.describe("frameworkEntry composition routing", () => {
  // The local server may be reused: a todo left by an earlier test / run would
  // make text-based "is visible" assertions match a stale row, hiding whether
  // this mutation was really written. Clear the data through the public HTTP API
  // before each test, matching the shared e2e specs.
  test.beforeEach(async ({ baseURL }) => {
    await resetTodos(baseURL!);
  });

  test("requests under prefix are handled by the Vultro runtime", async ({ request }) => {
    const res = await request.get("/v1/health");
    expect(res.status()).toBe(200);
    const body = (await res.json()) as { ok?: boolean };
    expect(body.ok).toBe(true);
  });

  test("pages outside prefix are rendered by TanStack Start SSR", async ({ request }) => {
    const res = await request.get("/");
    expect(res.status()).toBe(200);
    const html = await res.text();
    // TanStack Start's SSR streaming marker (only present in the hydration script).
    expect(html).toContain("data-tsr-stream-part");
    // Root route head (from src/routes/__root.tsx).
    expect(html).toContain("Vultro · Todo List (TanStack Start)");
  });

  test("the shared Todo app is interactive on the composed Worker (Convex live subscriptions)", async ({
    page,
    context,
  }) => {
    await page.goto("/");
    await waitForAppReady(page);
    // Skeleton of the shared App (from @vultro/play-shared/src/App).
    await expect(page.getByRole("heading", { name: /Write down what/ })).toBeVisible();
    // Add a todo: verifies that after SSR hydration ConvexReactClient connects
    // to <prefix>/api.
    const text = "frameworkEntry smoke";
    const input = page.getByRole("textbox", { name: "New todo" });
    await input.fill(text);
    await input.press("Enter");

    // The App inserts the new row optimistically, so its checkbox / delete
    // button start out disabled. Waiting for the checkbox to become enabled
    // proves the mutation committed and the subscription delivered the server
    // document, rather than only local optimistic data.
    const row = page.locator("li", { hasText: text });
    await expect(row).toBeVisible();
    await expect(row.getByRole("checkbox")).toBeEnabled();

    // A second page receives the same record over the WebSocket without
    // reloading, confirming live subscriptions work.
    const observer = await context.newPage();
    await observer.goto("/");
    await waitForAppReady(observer);
    await expect(observer.getByText(text)).toBeVisible();
  });

  test("unknown non-static paths reach the Worker (not_found_handling: none)", async ({
    request,
  }) => {
    // An unknown path outside /assets/*: neither Vultro nor TanStack has this
    // route, so a clear 404 is expected rather than the SPA index.html (200).
    const res = await request.get("/no-such-page-anywhere");
    expect(res.status()).toBe(404);
  });
});
