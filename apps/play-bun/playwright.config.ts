import { defineConfig, devices } from "@playwright/test";

/**
 * Bun 运行时 app 的 Playwright 配置。
 *
 * `webServer` 启动 `vultro dev`：Vite 前端 + Bun 子进程（Unix socket）。
 * 测试文件在 `packages/play-shared/e2e`，三个运行时 app 共用同一组用例。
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
    baseURL: "http://localhost:8788",
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: "bun run dev",
    // 等 Bun 子进程的 `/v1/health` 就绪，而不是只等 Vite 首页。
    url: "http://localhost:8788/v1/health",
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
  projects: [
    {
      name: "bun",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
