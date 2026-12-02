import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider, ConvexReactClient } from "convex/react";
import App from "./App";
import { ROUTE_PREFIX } from "./route-prefix";
// 先加载 @vultro/ui 的 Tailwind / shadcn 主题，再加载 play 自己的样式，
// 让 play 的深色主题变量可以覆盖默认值。
import "@vultro/ui/globals.css";
import "./styles.css";

/**
 * React 客户端入口。
 *
 * - 页面与后端由同一个 Worker 提供，因此默认连接 `window.location.origin`；
 * - 如果前后端分开部署，可以在构建时设置 `VITE_CONVEX_URL`；
 * - `ConvexReactClient` 会自动连接我们实现的 `/api/<version>/sync`
 *   WebSocket 协议，所以 `useQuery` 是实时订阅，而不是轮询。
 *
 * 关于 `import.meta.env`：这是 Vite 专有的注入。同一份源码也被
 * `apps/play-bun` 用 Bun 的 HTML 打包器加载，那里 `import.meta.env`
 * 是 `undefined`，直接访问 `.VITE_CONVEX_URL` 会抛
 * `Cannot read properties of undefined`。所以先做可选链再取默认值。
 */
const configuredUrl = (import.meta as { env?: Record<string, string | undefined> }).env
  ?.VITE_CONVEX_URL;

/**
 * 后端接口前缀。
 *
 * 页面资源仍在根路径，但接口挂在 `ROUTE_PREFIX` 下。`ConvexReactClient`
 * 会把这里当作 origin 再拼 `/api/<version>/sync`，所以传入带前缀的地址
 * 就能连上；`index.html` 和静态资源不需要跟着改。
 */
const apiPrefix = ROUTE_PREFIX.trim().replace(/^\/+|\/+$/g, "");
const address =
  configuredUrl ?? `${window.location.origin}${apiPrefix ? `/${apiPrefix}` : ""}`;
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
