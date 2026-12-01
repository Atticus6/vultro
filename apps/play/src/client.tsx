import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider, ConvexReactClient } from "convex/react";
import App from "./App";
import "./styles.css";

/**
 * React 客户端入口。
 *
 * - 页面与后端由同一个 Worker 提供，因此默认连接 `window.location.origin`；
 * - 如果前后端分开部署，可以在构建时设置 `VITE_CONVEX_URL`；
 * - `ConvexReactClient` 会自动连接我们实现的 `/api/<version>/sync`
 *   WebSocket 协议，所以 `useQuery` 是实时订阅，而不是轮询。
 */
const address = import.meta.env.VITE_CONVEX_URL ?? window.location.origin;
// 我们的后端可能部署在 workers.dev 或自定义域名，不是 Convex 官方的
// `*.convex.cloud`，因此关闭客户端默认的部署 URL 校验。
const convex = new ConvexReactClient(address, {
  skipConvexDeploymentUrlCheck: true,
});

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");

createRoot(root).render(
  <StrictMode>
    <ConvexProvider client={convex}>
      <App />
    </ConvexProvider>
  </StrictMode>,
);
