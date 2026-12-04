import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { VultroConvexProvider } from "./convex-client";
// 先加载 @vultro/ui 的 Tailwind / shadcn 主题，再加载 play 自己的样式，
// 让 play 的深色主题变量可以覆盖默认值。
import "@vultro/ui/globals.css";
import "./styles.css";

/**
 * React 客户端入口（SPA 形态：index.html + #root）。
 *
 * - 页面与后端由同一个 Worker 提供，因此默认连接 `window.location.origin`；
 * - 如果前后端分开部署，可以在构建时设置 `VITE_CONVEX_URL`；
 * - `ConvexReactClient` 会自动连接我们实现的 `/api/<version>/sync`
 *   WebSocket 协议，所以 `useQuery` 是实时订阅，而不是轮询。
 *
 * 客户端创建与 Provider 抽在 `convex-client.tsx`，供 TanStack Start 等
 * 非 SPA 宿主复用；这个文件只负责挂载到 `#root`。
 */
const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");

createRoot(root).render(
  <StrictMode>
    <VultroConvexProvider>
      <App />
    </VultroConvexProvider>
  </StrictMode>,
);
