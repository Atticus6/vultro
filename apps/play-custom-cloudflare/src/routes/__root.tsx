import { HeadContent, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";
import { VultroConvexProvider } from "@vultro/play-shared/src/convex-client";
// 先加载 @vultro/ui 的 Tailwind / shadcn 主题，再加载 play 自己的样式，
// 与 SPA（play-shared/src/client.tsx）保持同一套样式来源。
import "@vultro/ui/globals.css";
import "@vultro/play-shared/src/styles.css";

/**
 * TanStack Start 的根路由（HTML document shell）。
 *
 * Vultro 的 API 在 `/v1` 前缀下（见 vultro.config.ts），这里的 React
 * 页面只负责自己的前端路由；页面组件通过 `VultroConvexProvider` 连接
 * `<prefix>/api/*` 后端。
 */
export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { name: "color-scheme", content: "dark" },
      { title: "Vultro · Todo List (TanStack Start)" },
    ],
  }),
  component: RootDocument,
});

function RootDocument() {
  return (
    <html lang="zh-CN" className="dark">
      <head>
        <HeadContent />
      </head>
      <body>
        <VultroConvexProvider>
          <Outlet />
        </VultroConvexProvider>
        <Scripts />
      </body>
    </html>
  );
}
