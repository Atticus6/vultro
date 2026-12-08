import { defineConfig, devices } from "@playwright/test";

/**
 * Playwright config for the Cloud (workerd) runtime app.
 *
 * `webServer` starts `vultro dev`: the Vite frontend plus a local workerd
 * process.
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
    baseURL: "http://localhost:8790",
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: "bun run dev",
    // Wait for `/v1/health` instead of just the Vite landing page.
    url: "http://localhost:8790/v1/health",
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
  projects: [
    {
      name: "cloud",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
