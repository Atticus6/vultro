import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";

/**
 * 首页路由：演示 TanStack Start 的 SSR + server function。
 *
 * server function 在 Worker 里执行，`fetch` 必须用绝对 URL——通过
 * `getRequest()` 拿到原始请求的 origin 再拼 Vultro API 路径。
 * 可以在这里访问 Vultro 的 HTTP API（`/v1/api/*`，见 vultro.config.ts
 * 的 prefix）或其它平台能力。
 */
const getGreeting = createServerFn({ method: "GET" }).handler(async () => {
  const request = getRequest();
  const origin = request ? new URL(request.url).origin : "http://localhost";
  const res = await fetch(`${origin}/v1/health`);
  const health = (await res.json()) as { ok?: boolean };
  return `Vultro runtime ${health.ok ? "healthy" : "unhealthy"} · TanStack Start SSR`;
});

export const Route = createFileRoute("/")({
  loader: async () => await getGreeting(),
  component: Home,
});

function Home() {
  const message = Route.useLoaderData();
  return (
    <main
      style={{
        fontFamily: "system-ui, sans-serif",
        display: "grid",
        placeItems: "center",
        minHeight: "100vh",
        gap: 12,
      }}
    >
      <h1>TanStack Start + Vultro</h1>
      <p>{message}</p>
      <ul>
        <li>
          <code>/v1/*</code> → Vultro 运行时（Convex API / 同步 / 系统接口）
        </li>
        <li>
          <code>其余路径</code> → TanStack Start（本页面由 SSR 渲染）
        </li>
      </ul>
    </main>
  );
}
