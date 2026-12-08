import { defineConfig, devices } from "@playwright/test";

/**
 * Playwright config for the Cloudflare runtime app.
 *
 * - `webServer` starts `vultro dev` (Vite + Cloudflare plugin + Durable Object);
 * - two projects: `shared` runs the shared Todo E2E specs
 *   (plays/play-shared/e2e) and `composition` runs this app's own
 *   frameworkEntry routing tests (./e2e);
 * - port 8791 belongs to this app alone so it never reuses a wrong server from
 *   another runtime app.
 */
export default defineConfig({
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: [["list"]],
  timeout: 30_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: "http://localhost:8791",
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: "bun run dev",
    // Wait for the backend health check instead of just the Vite landing page:
    // `/v1/health` only returns 200 once the Cloudflare Worker is ready.
    url: "http://localhost:8791/v1/health",
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
  projects: [
    {
      name: "shared",
      testDir: "../play-shared/e2e",
      testMatch: "**/*.e2e.ts",
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "composition",
      testDir: "./e2e",
      testMatch: "**/*.e2e.ts",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
