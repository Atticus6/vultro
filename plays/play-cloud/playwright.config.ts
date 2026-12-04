import { defineConfig, devices } from "@playwright/test";

/**
 * Cloud（workerd）运行时 app 的 Playwright 配置。
 *
 * `webServer` 启动 `vultro dev`：Vite 前端 + 本地 workerd 进程。
 */
export default defineConfig({
  testDir: "../../packages/play-shared/e2e",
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
    // 等 `/v1/health` 就绪，而不是只等 Vite 首页。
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
