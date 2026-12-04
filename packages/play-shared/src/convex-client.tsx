import { useMemo, type ReactNode } from "react";
import { ConvexProvider, ConvexReactClient } from "convex/react";
import { ROUTE_PREFIX } from "./route-prefix";

/**
 * 解析 Convex 后端地址。
 *
 * 优先级：显式传入的 `configuredUrl` > 构建时 `VITE_CONVEX_URL` >
 * `origin + ROUTE_PREFIX`。`ConvexReactClient` 会把这里当作 origin 再拼
 * `/api/<version>/sync`，所以传入带前缀的地址就能连上。
 *
 * 关于 `import.meta.env`：这是 Vite 专有的注入。同一份源码也被
 * `apps/custom` 用 Bun 的 HTML 打包器加载，那里 `import.meta.env`
 * 是 `undefined`，直接访问 `.VITE_CONVEX_URL` 会抛
 * `Cannot read properties of undefined`。所以先做可选链再取默认值。
 */
export function resolveConvexAddress(origin: string, configuredUrl?: string): string {
  const fromEnv = (import.meta as { env?: Record<string, string | undefined> }).env
    ?.VITE_CONVEX_URL;
  const apiPrefix = ROUTE_PREFIX.trim().replace(/^\/+|\/+$/g, "");
  return configuredUrl ?? fromEnv ?? `${origin}${apiPrefix ? `/${apiPrefix}` : ""}`;
}

/**
 * 创建连接 Vultro 后端的 `ConvexReactClient`。
 *
 * 我们的后端可能部署在 workers.dev 或自定义域名，不是 Convex 官方的
 * `*.convex.cloud`，因此关闭客户端默认的部署 URL 校验。
 * `origin` 省略时取 `window.location.origin`（页面与后端由同一个
 * Worker 提供的部署形态）；SSR 环境没有 window，需要显式传入。
 */
export function createConvexClient(origin?: string): ConvexReactClient {
  const resolvedOrigin =
    origin ?? (typeof window !== "undefined" ? window.location.origin : "");
  return new ConvexReactClient(resolveConvexAddress(resolvedOrigin), {
    skipConvexDeploymentUrlCheck: true,
  });
}

/**
 * 包裹 Convex context 的通用 Provider。
 *
 * 供各种前端宿主复用（SPA 的 `client.tsx`、TanStack Start 的根路由等）：
 * - SSR 宿主（TanStack Start / Next.js）里 client components 也会在服务端
 *   渲染一次——这里同样创建 `ConvexReactClient`（构造函数不建立连接；
 *   SSR 渲染只调 `getLocalResults`，WebSocket 订阅在客户端的 effect 里
 *   才会发生），否则 `useQuery` 在服务端找不到 client 会把整棵树打断成
 *   客户端渲染；
 * - 服务端没有 `window`，origin 用占位地址（服务端不会真正发请求）；
 * - `useMemo` 保证每次渲染（包括并发请求之间）不重复创建实例。
 */
export function VultroConvexProvider({ children }: { children: ReactNode }) {
  const client = useMemo(
    () =>
      createConvexClient(
        typeof window !== "undefined" ? window.location.origin : "http://localhost",
      ),
    [],
  );
  return <ConvexProvider client={client}>{children}</ConvexProvider>;
}
