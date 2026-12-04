import { defineConfig, devices } from "@playwright/test";

/**
 * Cloudflare 运行时 app 的 Playwright 配置。
 *
 * - `webServer` 启动 `vultro dev`（Vite + Cloudflare 插件 + Durable Object）；
 * - 两个 project：`shared` 跑共享的 Todo E2E（packages/play-shared/e2e），
 *   `composition` 跑本 app 特有的 frameworkEntry 组合路由测试（./e2e）；
 * - 端口 8791 是本 app 专用，避免和其它运行时 app 复用错误服务。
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
    // 等后端健康检查，而不是只等 Vite 首页：Cloudflare Worker 就绪后
    // `/v1/health` 才会返回 200。
    url: "http://localhost:8791/v1/health",
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
  projects: [
    {
      name: "shared",
      testDir: "../../packages/play-shared/e2e",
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
