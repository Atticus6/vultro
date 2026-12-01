import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/**
 * Vite 同时构建两个环境：
 * - 浏览器端：index.html -> src/client.tsx（React todo list）
 * - Worker 端：src/index.ts（Convex 兼容后端）
 *
 * @cloudflare/vite-plugin 会把客户端产物作为 Worker 的静态资源发布，
 * 生产环境由 Cloudflare Assets 直接服务，开发环境由 Vite dev server 服务。
 */

/**
 * 允许跨域访问 dashboard API 的本地开发 origin。
 *
 * 除了 `apps/dashboard-embedded`（5174）之外，还放行 Convex 官方的
 * embedded page，方便在同一个宿主页面里对比两个 Dashboard 的嵌入协议。
 * 非 localhost 部署仍然由 `@vultro/core` 的 `VULTRO_ADMIN_TOKEN` /
 * `VULTRO_DASHBOARD_ORIGINS` 控制，不会因为这份开发配置而暴露数据。
 */
const DASHBOARD_DEV_ORIGINS = new Set([
  "http://localhost:5174",
  "http://127.0.0.1:5174",
  "http://127.0.0.1:5175",
  // 本地用官方 dashboard-self-hosted 做对比（NEXT_PUBLIC_SKIP_LOGIN）
  "http://localhost:6791",
  "http://127.0.0.1:6791",
  "http://localhost:6792",
  "http://127.0.0.1:6792",
  "https://dashboard-embedded.convex.dev",
]);

/** 只有 dashboard API 与 Convex HTTP API 需要这份开发期 CORS。 */
function needsDashboardCors(pathname: string): boolean {
  return pathname.startsWith("/_dashboard/api/") || pathname.startsWith("/api/");
}

/**
 * 开发期 dashboard CORS / 预检中间件。
 *
 * 生产环境由 `@vultro/core` 的 `DashboardService` 处理 CORS；但 Vite dev
 * server 会自己拦截 OPTIONS 预检，导致：
 * - 自定义头 `x-vultro-admin-key` 的预检失败；
 * - 公网 origin（Convex 官方 embedded page）访问 localhost 时被 Chrome 的
 *   Private Network Access 拒绝。
 *
 * 这个中间件只在 dev 生效，显式实现与 Worker 一致的预检响应，并补上
 * `Access-Control-Allow-Private-Network`，让本地也能用官方页面做对比测试。
 */
function dashboardDevCors(): Plugin {
  return {
    name: "vultro-dashboard-dev-cors",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const pathname = (request.url ?? "/").split("?")[0] ?? "/";
        if (!needsDashboardCors(pathname)) {
          next();
          return;
        }

        const originHeader = request.headers.origin;
        const origin = typeof originHeader === "string" ? originHeader : "";
        let normalized = "";
        try {
          normalized = origin ? new URL(origin).origin : "";
        } catch {
          normalized = "";
        }
        // 只允许显式列出的公网 / 本地 origin；用规范化后的 origin 比较，
        // 避免 `https://evil.example.com.dashboard-embedded.convex.dev` 之类的前缀欺骗。
        if (!normalized || !DASHBOARD_DEV_ORIGINS.has(normalized)) {
          if (request.method === "OPTIONS") {
            response.statusCode = 403;
            response.end();
            return;
          }
          next();
          return;
        }

        // 非预检请求也要补 CORS 头；@vultro/core 的 dashboard 允许列表
        // 默认只含 5174，本地官方 dashboard 6792 需要这份 dev 兼容头。
        response.setHeader("access-control-allow-origin", origin);
        response.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
        response.setHeader(
          "access-control-allow-headers",
          "authorization, content-type, x-vultro-admin-key, convex-client",
        );
        response.setHeader("access-control-expose-headers", "content-type");
        response.setHeader("access-control-max-age", "600");
        response.setHeader("vary", "Origin");
        if (request.headers["access-control-request-private-network"] === "true") {
          response.setHeader("access-control-allow-private-network", "true");
        }
        if (request.method === "OPTIONS") {
          response.statusCode = 204;
          response.end();
          return;
        }
        next();
      });
    },
  };
}

export default defineConfig({
  plugins: [dashboardDevCors(), react(), tailwindcss(), cloudflare()],
  server: {
    // 由上面的中间件接管 dashboard API 的预检；关闭 Vite 自带 CORS，
    // 避免它用一套不同的 header 规则覆盖 Worker 的白名单语义。
    cors: false,
  },
});
