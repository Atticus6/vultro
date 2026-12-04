import { HeadContent, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";
import "../styles.css";

/**
 * TanStack Start 的根路由（HTML document shell）。
 *
 * Vultro 的 API 在 `/v1` 前缀下（见 vultro.config.ts），这里的 React
 * 页面只负责自己的前端路由；前端通过 `<prefix>/api/*` 调用 Vultro。
 */
export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "play · TanStack Start + Vultro" },
    ],
  }),
  component: RootDocument,
});

function RootDocument() {
  return (
    <html lang="zh-CN">
      <head>
        <HeadContent />
      </head>
      <body>
        <Outlet />
        <Scripts />
      </body>
    </html>
  );
}
