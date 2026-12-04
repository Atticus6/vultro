/**
 * 客户端入口。
 *
 * 生产环境每个页面都有 SSG 生成的完整 HTML，用于首屏与 SEO；客户端启动后
 * 用 createRoot 接管交互。
 *
 * 这里刻意不使用 hydrateRoot：TanStack Router 的 hydration 依赖 SSR 阶段
 * 写入的 `window.$_TSR` 脱水数据，而本项目的 SSG 只输出静态 HTML，没有这套
 * 运行时桥接。强行 hydrate 会让 RouterProvider 在客户端多包一层 Suspense，
 * 与静态 HTML 不一致。静态 HTML 已经包含正确内容，createRoot 重新渲染同一棵
 * 树不会造成可见闪烁，同时避免 hydration mismatch。
 */

import { createRoot } from "react-dom/client";
import { RouterProvider } from "@tanstack/react-router";
import { createAppRouter } from "./router";
import "./styles/global.css";

const router = createAppRouter();
const container = document.getElementById("root");
if (!container) {
  throw new Error("找不到 #root 容器");
}

// 先完成当前 URL 的匹配，再第一次渲染，避免首帧出现 pending 占位。
await router.load();
createRoot(container).render(<RouterProvider router={router} />);
