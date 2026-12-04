import { createRouter } from "@tanstack/react-router";
import { routeTree } from "./routeTree.gen";

/**
 * TanStack Start 的路由器实例工厂。
 *
 * 每次请求都会调用（SSR 不能复用带请求上下文的 router），
 * `routeTree.gen.ts` 由 `tanstackStart()` Vite 插件在 dev / build 时生成。
 */
export function getRouter() {
  return createRouter({ routeTree });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
