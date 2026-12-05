import { ConvexHttpClient } from "convex/browser";
import { api } from "../convex/_generated/api";

/**
 * Playwright 测试使用的后端辅助函数。
 *
 * 浏览器页面和测试进程连的是同一个 deployment，因此每个测试开始前
 * 通过公开的 Convex HTTP API 清空数据，保证断言不依赖上一个测试的残留。
 * 这里刻意不使用 internal 函数：测试进程和普通客户端一样，只走公开 API。
 *
 * 各运行时 app 使用不同端口（8787 / 8788 / 8789 / 8790），所以 baseURL 由
 * 每个测试从 Playwright 的 `baseURL` fixture 传进来，而不是写死。
 */

/** 创建一个新的 HTTP 客户端；每个 helper 调用独立，避免 mutation 队列互相影响。 */
function createClient(baseURL: string): ConvexHttpClient {
  // API 挂在 `/v1` 下（见各 app 的 `vultro.config.ts` 的 `prefix`）。
  const apiUrl = `${baseURL.replace(/\/+$/, "")}/v1`;
  return new ConvexHttpClient(apiUrl, {
    // 本地 / 自托管地址不是 `*.convex.cloud`，关闭官方 URL 校验。
    skipConvexDeploymentUrlCheck: true,
  });
}

/** 删除当前 deployment 里的全部 todo。 */
export async function resetTodos(baseURL: string): Promise<void> {
  const client = createClient(baseURL);
  const todos = await client.query(api.todos.list, {});
  await Promise.all(
    todos.map((todo) => client.mutation(api.todos.remove, { id: todo._id })),
  );
}

/** 删除当前 deployment 里的全部文件（同时清理 storage 字节）。 */
export async function resetFiles(baseURL: string): Promise<void> {
  const client = createClient(baseURL);
  await client.mutation(api.files.clear, {});
}

/**
 * 等待前端应用完成客户端水合，之后再模拟键盘输入。
 *
 * 为什么需要：SSR 宿主（TanStack Start）的表单在 HTML 里就存在，React
 * 水合完成之前按 Enter / 点击不会触发任何事件（监听器还没挂上）；SPA
 * 宿主的表单由 React 渲染出来，天然满足这个条件，所以等待是幂等的。
 *
 * 判定规则：
 * - 表单元素必须已经出现；
 * - 应用在 `useEffect` 里写入 `data-vultro-hydrated="true"`；effect 只在
 *   客户端 commit 后执行，说明 React 已经挂好表单的事件监听器。SPA 与
 *   SSR 宿主渲染的是同一份 App，因此两端规则一致。
 *
 * 不再依赖 TanStack 的 `$_TSR.hydrated`：那是框架内部实现细节，不同
 * 版本在成功水合后是否保留、何时翻转没有稳定保证；应用自己的 effect
 * 标记更贴近「表单可以安全输入」这个真正要求。
 */
export async function waitForAppReady(
  page: import("@playwright/test").Page,
): Promise<void> {
  await page.waitForFunction(() => {
    const input = document.querySelector<HTMLInputElement>(
      'input[aria-label="新建 todo"]',
    );
    if (!input) return false;
    return document.documentElement.dataset.vultroHydrated === "true";
  });
}
