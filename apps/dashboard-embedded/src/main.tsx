import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@vultro/ui/globals.css";
import "./styles.css";
import { App } from "./App";

/**
 * 纯前端 dashboard 入口。
 *
 * 主题（shadcn 变量、Tailwind）来自 `@vultro/ui`，本应用只提供 dashboard
 * 自己的页面样式和路由；没有 Worker / SSR，产物可以直接部署到静态托管。
 */
const container = document.getElementById("root");
if (!container) throw new Error("Missing #root element");

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
