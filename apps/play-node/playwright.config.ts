import { defineConfig, devices } from "@playwright/test";

/**
 * Node 运行时 app 的 Playwright 配置。
 *
 * `webServer` 启动 `vultro dev`：Vite 前端 + Node 子进程（jiti + Unix socket）。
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
    baseURL: "http://localhost:8789",
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: "bun run dev",
    // 等 Node 子进程的 `/v1/health` 就绪，而不是只等 Vite 首页；
    // jiti 启动 Node 比 Vite 慢，提前跑测试会碰到 dev.sock 不存在。
    url: "http://localhost:8789/v1/health",
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
  projects: [
    {
      name: "node",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
