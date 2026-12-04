/**
 * TanStack Router 路由树。
 *
 * 文档页使用一个 splat 路由 `/docs/$`：它同时匹配 `/docs` 与
 * `/docs/<section>/<page>`，页面内容由 URL 在构建期生成的数据里查找。
 */

import {
  createBrowserHistory,
  createRootRoute,
  createRoute,
  createRouter,
  type RouterHistory,
} from "@tanstack/react-router";
import { RootLayout } from "./layouts/root-layout";
import { DocsPage } from "./pages/docs";
import { HomePage } from "./pages/home";
import { NotFoundPage } from "./pages/not-found";

const rootRoute = createRootRoute({
  component: RootLayout,
  notFoundComponent: NotFoundPage,
});

const homeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: HomePage,
});

const docsSplatRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/docs/$",
  component: DocsPage,
});

const routeTree = rootRoute.addChildren([homeRoute, docsSplatRoute]);

/**
 * 创建 router。
 *
 * 传入 `history` 时（SSR / SSG）使用内存历史，并关闭滚动恢复；
 * 浏览器端默认使用 createBrowserHistory。
 */
export function createAppRouter(options: { history?: RouterHistory } = {}) {
  const isServer = Boolean(options.history);
  return createRouter({
    routeTree,
    history: options.history ?? createBrowserHistory(),
    defaultPreload: false,
    scrollRestoration: !isServer,
    notFoundMode: "root",
  });
}
