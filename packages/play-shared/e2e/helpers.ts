import { ConvexHttpClient } from "convex/browser";
import { api } from "../convex/_generated/api";

/**
 * Playwright 测试使用的后端辅助函数。
 *
 * 浏览器页面和测试进程连的是同一个 deployment，因此每个测试开始前
 * 通过公开的 Convex HTTP API 清空数据，保证断言不依赖上一个测试的残留。
 * 这里刻意不使用 internal 函数：测试进程和普通客户端一样，只走公开 API。
 *
 * 三个运行时 app 使用不同端口（8787 / 8788 / 8789），所以 baseURL 由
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
