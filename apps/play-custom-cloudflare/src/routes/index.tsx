import { createFileRoute } from "@tanstack/react-router";
import App from "@vultro/play-shared/src/App";

/**
 * 首页路由：直接渲染 play-shared 的共享 Todo / Files 应用。
 *
 * 与其它 play 运行时 app 完全同一份业务 UI；区别只在前端宿主——
 * 这里由 TanStack Start 做 SSR + 客户端水合，Convex 客户端由根路由的
 * `VultroConvexProvider` 提供，连接 `<prefix>/api/*`（见 vultro.config.ts）。
 */
export const Route = createFileRoute("/")({
  component: Home,
});

function Home() {
  return <App />;
}
