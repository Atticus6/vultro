/**
 * custom 的浏览器入口。
 *
 * 为什么不用 `@vultro/play-shared/src/client`：
 *
 * 那个文件里 `import "@vultro/ui/globals.css"` 的 `@source` 是相对 ui 包目录
 * 写的，从 custom 编译会扫到无关目录。这里用本应用自己的
 * `styles.css`（主题变量与 ui 一致，但扫描范围只覆盖 custom 用到的源码）。
 *
 * 除样式入口外，挂载逻辑与 `@vultro/play-shared/src/client` 保持一致。
 */

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider, ConvexReactClient } from "convex/react";
import App from "@vultro/play-shared/src/App";
// 前后端共用的 API 前缀（页面资源不跟随它）。
import { ROUTE_PREFIX } from "@vultro/play-shared/src/route-prefix";
// 本应用的 Tailwind 入口；由 bun-plugin-tailwind 在 Bun.serve 内编译
// （见 bunfig.toml 的 [serve.static].plugins）。
import "./styles.css";

/**
 * 连接地址。
 *
 * 页面与后端同源，因此默认用 `window.location.origin`；
 * 也可以用 `VITE_CONVEX_URL` 指向别的 deployment。Bun 没有 Vite 的
 * `import.meta.env`，所以这里做可选链兜底。
 *
 * 后端接口可能挂在 `ROUTE_PREFIX` 下（见 `play/src/route-prefix.ts`），
 * 而页面资源仍在根路径。`ConvexReactClient` 会把传入的地址当作 origin
 * 再拼 `/api/<version>/sync`，所以这里要把前缀加上。
 */
const configuredUrl = (import.meta as { env?: Record<string, string | undefined> }).env
  ?.VITE_CONVEX_URL;
const apiPrefix = ROUTE_PREFIX.trim().replace(/^\/+|\/+$/g, "");
const address =
  configuredUrl ?? `${window.location.origin}${apiPrefix ? `/${apiPrefix}` : ""}`;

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
