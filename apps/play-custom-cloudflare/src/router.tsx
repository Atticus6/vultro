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

// 这里刻意不做 `declare module "@tanstack/react-router" { interface Register }`
// 的全局增强：本示例没有使用 `<Link>`，而全局 Register 在同一 TS program
// （根目录 `bun check`）里会和 `apps/dashboard-self-hosted` 的同名声明冲突
// （两个 app 的 routeTree 类型不同）。需要类型安全的 Link 时，改用
// router 实例导出的 scoped Link，避免污染全局模块。
