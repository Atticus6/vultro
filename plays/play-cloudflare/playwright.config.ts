import { defineConfig, devices } from "@playwright/test";

/**
 * Playwright config for the Cloudflare runtime app.
 *
 * - `webServer` starts `vultro dev` (Vite + Cloudflare plugin + Durable Object);
 * - the specs live in `plays/play-shared/e2e` and are shared by all three
 *   runtime apps;
 * - port 8787 belongs to the Cloudflare app alone so it never reuses a wrong
 *   server from the Bun / Node apps.
 */
export default defineConfig({
  testDir: "../play-shared/e2e",
  testMatch: "**/*.e2e.ts",
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: [["list"]],
  timeout: 30_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: "http://localhost:8787",
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: "bun run dev",
    // Wait for the backend health check instead of just the Vite landing page:
    // `/v1/health` only returns 200 once the Cloudflare Worker is ready.
    url: "http://localhost:8787/v1/health",
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
  projects: [
    {
      name: "cloudflare",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
