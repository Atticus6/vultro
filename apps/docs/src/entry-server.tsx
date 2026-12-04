/**
 * SSR / SSG 渲染入口。
 *
 * `scripts/prerender.ts` 会为每个静态 URL 调用一次 `render(url)`。
 * 这里不依赖浏览器 API：主题与搜索的状态都在 effect 里，渲染阶段不会执行。
 */

import { renderToString } from "react-dom/server";
import { RouterProvider } from "@tanstack/react-router";
import { createMemoryHistory } from "@tanstack/react-router";
import { createAppRouter } from "./router";

export async function render(url: string): Promise<{ html: string }> {
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [url] }),
  });
  await router.load();
  const html = renderToString(<RouterProvider router={router} />);
  return { html };
}
