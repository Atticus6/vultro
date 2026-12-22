/**
 * `vultro create` 生成项目的文件模板。
 *
 * 提供 Todo 项目的 HTML 和 React 连接入口。
 * 所有函数都是纯字符串渲染，方便测试直接断言生成内容。
 */

/** 渲染 Todo 项目的 HTML 入口。 */
export function renderIndexHtml(name: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${name} · Vultro Todo</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
`;
}

/** 渲染 React 入口：连接当前站点的 /convex 后端。 */
export function renderMain(): string {
  return `import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider, ConvexReactClient } from "convex/react";
import App from "./App";
import "./styles.css";

/**
 * ${"The page and backend are served by the same Vite dev server / Nitro app, so the client connects to the current origin's /convex prefix. Use VITE_CONVEX_URL when they are deployed separately."}
 */
function resolveConvexUrl(): string {
  const injected = (
    import.meta as ImportMeta & {
      env?: Record<string, string | undefined>;
    }
  ).env?.VITE_CONVEX_URL;
  if (typeof injected === "string" && injected.length > 0) {
    return new URL(injected, window.location.origin).href;
  }
  return new URL("/convex", window.location.origin).href;
}

const client = new ConvexReactClient(resolveConvexUrl(), {
  skipConvexDeploymentUrlCheck: true,
});

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");

createRoot(root).render(
  <StrictMode>
    <ConvexProvider client={client}>
      <App />
    </ConvexProvider>
  </StrictMode>,
);
`;
}
