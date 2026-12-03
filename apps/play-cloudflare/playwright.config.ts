import { defineConfig, devices } from "@playwright/test";

/**
 * Cloudflare 运行时 app 的 Playwright 配置。
 *
 * - `webServer` 启动 `vultro dev`（Vite + Cloudflare 插件 + Durable Object）；
 * - 测试文件在 `packages/play-shared/e2e`，三个运行时 app 共用同一组用例；
 * - 端口 8787 是 Cloudflare app 专用，避免和 Bun / Node app 复用错误服务。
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
    baseURL: "http://localhost:8787",
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: "bun run dev",
    // 等后端健康检查，而不是只等 Vite 首页：Cloudflare Worker 就绪后
    // `/v1/health` 才会返回 200。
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
