import { expect, test } from "@playwright/test";
import { waitForAppReady } from "../../../packages/play-shared/e2e/helpers";

/**
 * frameworkEntry 组合模式的端到端测试。
 *
 * 验证三种请求在同一 Worker 上的路由拆分（见 vultro.config.ts）：
 * - `<prefix>/**`（/v1）→ Vultro 运行时（Convex API / 同步 / 系统接口）；
 * - 其余页面路径 → TanStack Start（SSR + 客户端水合）；
 * - 静态资源 → Cloudflare Assets（assets-first，不经 Worker）。
 */
test.describe("frameworkEntry 组合路由", () => {
  test("prefix 下的请求由 Vultro 运行时处理", async ({ request }) => {
    const res = await request.get("/v1/health");
    expect(res.status()).toBe(200);
    const body = (await res.json()) as { ok?: boolean };
    expect(body.ok).toBe(true);
  });

  test("prefix 外的页面由 TanStack Start SSR 渲染", async ({ request }) => {
    const res = await request.get("/");
    expect(res.status()).toBe(200);
    const html = await res.text();
    // TanStack Start 的 SSR 流式标记（只在水合脚本里出现）。
    expect(html).toContain("data-tsr-stream-part");
    // 根路由 head（来自 src/routes/__root.tsx）。
    expect(html).toContain("Vultro · Todo List (TanStack Start)");
  });

  test("共享 Todo 应用在组合 Worker 上可交互（Convex 实时订阅）", async ({ page }) => {
    await page.goto("/");
    await waitForAppReady(page);
    // 共享 App 的骨架（来自 @vultro/play-shared/src/App）。
    await expect(page.getByRole("heading", { name: /把今天要做的事/ })).toBeVisible();
    // 输入一条 todo：验证 SSR 水合后 ConvexReactClient 连上了 <prefix>/api。
    const input = page.getByRole("textbox", { name: "新建 todo" });
    await input.fill("frameworkEntry 冒烟");
    await input.press("Enter");
    await expect(page.getByText("frameworkEntry 冒烟")).toBeVisible();
  });

  test("未知的非静态路径落到 Worker（not_found_handling: none）", async ({ request }) => {
    // /assets/* 之外的未知路径：Vultro 与 TanStack 都没有这个路由，
    // 期望明确的 404 而不是 SPA 的 index.html（200）。
    const res = await request.get("/no-such-page-anywhere");
    expect(res.status()).toBe(404);
  });
});
