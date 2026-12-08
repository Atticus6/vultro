import { ConvexHttpClient } from "convex/browser";
import { api } from "../convex/_generated/api";

/**
 * Backend helpers used by the Playwright tests.
 *
 * The browser page and the test process talk to the same deployment, so each
 * test clears its data through the public Convex HTTP API first, keeping
 * assertions independent of leftovers from the previous test. Internal
 * functions are deliberately avoided: like any normal client, the test process
 * only uses the public API.
 *
 * Each runtime app listens on a different port (8787 / 8788 / 8789 / 8790), so
 * baseURL is passed in from Playwright's `baseURL` fixture instead of hardcoded.
 */

/**
 * Create a new HTTP client; each helper call is independent so mutation queues do
 * not interfere with each other.
 */
function createClient(baseURL: string): ConvexHttpClient {
  // The API is mounted under `/v1` (see `prefix` in each app's `vultro.config.ts`).
  const apiUrl = `${baseURL.replace(/\/+$/, "")}/v1`;
  return new ConvexHttpClient(apiUrl, {
    // Local / self-hosted addresses are not `*.convex.cloud`, so skip the official URL check.
    skipConvexDeploymentUrlCheck: true,
  });
}

/** Delete every todo in the current deployment. */
export async function resetTodos(baseURL: string): Promise<void> {
  const client = createClient(baseURL);
  const todos = await client.query(api.todos.list, {});
  await Promise.all(
    todos.map((todo) => client.mutation(api.todos.remove, { id: todo._id })),
  );
}

/** Delete every file in the current deployment (storage bytes included). */
export async function resetFiles(baseURL: string): Promise<void> {
  const client = createClient(baseURL);
  await client.mutation(api.files.clear, {});
}

/**
 * Wait for the frontend app to finish client hydration before simulating keys.
 *
 * Why: in SSR hosts (TanStack Start) the form is already in the HTML, but Enter
 * and clicks trigger nothing until React hydrates because the listeners are not
 * attached yet. In SPA hosts React renders the form, so this condition holds from
 * the start and the wait is idempotent.
 *
 * Rules:
 * - the form element must already be present;
 * - the app sets `data-vultro-hydrated="true"` in a `useEffect`; the effect only
 *   runs after the client commit, meaning React has attached the form listeners.
 *   SPA and SSR hosts render the same App, so one rule covers both.
 *
 * TanStack's `$_TSR.hydrated` is no longer used: it is a framework
 * implementation detail with no guarantee that it survives or flips at a stable
 * point; the app's own effect marker matches the actual requirement — "the form
 * is safe to type into".
 */
export async function waitForAppReady(
  page: import("@playwright/test").Page,
): Promise<void> {
  await page.waitForFunction(() => {
    const input = document.querySelector<HTMLInputElement>(
      'input[aria-label="New todo"]',
    );
    if (!input) return false;
    return document.documentElement.dataset.vultroHydrated === "true";
  });
}
