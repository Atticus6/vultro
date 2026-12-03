import { createRouter } from "@tanstack/react-router";
import { routeTree } from "./routeTree.gen";

/**
 * 全局路由实例。
 *
 * TanStack Router 的文件路由在构建时扫描 `src/routes/**`，生成
 * `routeTree.gen.ts`。这里不手工维护父子关系，新增页面只需要加文件。
 */
export const router = createRouter({
  routeTree,
  // 默认滚动行为：切页回到顶部；浏览器前进 / 后退仍然由 popstate 恢复。
  defaultPreload: "intent",
  scrollRestoration: true,
});

// 让 `Link` 的 `to` 属性获得全局类型检查。
declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
