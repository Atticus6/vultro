import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "@tanstack/react-router";
import { router } from "./router";
import { applyInitialTheme } from "./lib/theme";
import "./styles.css";

/**
 * Dashboard 客户端入口。
 *
 * Vultro 自托管 dashboard 是一个纯 SPA：它不知道自己的构建目标，只负责
 * 连接用户在登录页填写的部署。路由、部署连接和主题都在各自的 Provider /
 * Router 里创建，`main.tsx` 只负责挂载。
 */
// 在 React 挂载前先应用主题，避免深色模式下首帧闪白。
applyInitialTheme();

const container = document.getElementById("root");
if (!container) throw new Error("Missing #root element");

createRoot(container).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);
