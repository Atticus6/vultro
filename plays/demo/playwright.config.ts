/** 三个 Playwright 项目共用同一组浏览器断言，差别仅在后端运行时。 */
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  outputDir: "./test-results",
  timeout: 45_000,
  // 顺序启动后端，避免三个 Nitro 构建并发拖慢 Miniflare 的启动握手。
  workers: 1,
  use: { browserName: "chromium", trace: "retain-on-failure" },
  projects: ["bun", "node", "cloudflare"].map((name) => ({ name })),
});
