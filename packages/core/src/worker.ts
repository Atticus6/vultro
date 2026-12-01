import type { DurableObjectNamespaceLike, RuntimeEnv } from "./platform.ts";

/**
 * ============================================================================
 * Worker 入口
 * ============================================================================
 *
 * 路由规则：
 * - `WS /api/<clientVersion>/sync` -> VultroSyncDO（官方 Convex 客户端的固定路径）
 * - `POST /api/query|mutation|action|function` -> VultroDO
 * - `GET /_dashboard` + `/_dashboard/api/*` -> VultroDO 的本地控制台
 * - `GET /health` -> VultroDO（诊断用）
 * - `GET /` -> 静态资源缺失时的兜底页（正常由 Cloudflare Assets 服务 React）
 *
 * 注意：
 * - `VultroDO` 的 `/internal/*` 路由只允许 `VultroSyncDO` 通过 DO binding
 *   直接调用，**不会**在 Worker 层暴露，避免客户端绕过 public/internal 检查。
 * - Worker 本身不持有数据库，所有状态都在 Durable Object 中，
 *   因此 Worker 可以水平扩展，事务仍然由单个 VultroDO 串行化。
 */
export function createRuntimeWorker() {
  return {
    async fetch(request: Request, env: RuntimeEnv, _ctx?: unknown): Promise<Response> {
      const url = new URL(request.url);

      // WebSocket 同步：Convex 客户端固定连接 /api/<version>/sync。
      if (url.pathname === "/sync" || url.pathname.endsWith("/sync")) {
        const namespace = env.VULTRO_SYNC_DO as DurableObjectNamespaceLike | undefined;
        if (!namespace) {
          return jsonError("VULTRO_SYNC_DO binding is missing", 500);
        }
        return namespace.get(namespace.idFromName("global")).fetch(request);
      }

      // 公开 HTTP API、本地 dashboard 与诊断路由交给事务 DO。
      // 注意：`/internal/*` 不在这里转发，只有 SyncDO 能通过 DO binding 访问。
      if (
        url.pathname.startsWith("/api/") ||
        url.pathname === "/_dashboard" ||
        url.pathname.startsWith("/_dashboard/") ||
        url.pathname === "/health"
      ) {
        const namespace = env.VULTRO_DO as DurableObjectNamespaceLike | undefined;
        if (!namespace) {
          return jsonError("VULTRO_DO binding is missing", 500);
        }
        return namespace.get(namespace.idFromName("global")).fetch(request);
      }

      if (url.pathname === "/" || url.pathname === "/index.html") {
        return new Response(FALLBACK_HTML, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }

      if (url.pathname === "/favicon.ico") {
        return new Response(null, { status: 204 });
      }

      return new Response("Not found", { status: 404 });
    },
  };
}

function jsonError(message: string, status: number): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * 静态资源兜底页。
 *
 * 正常部署时 `/` 由 Cloudflare Assets 提供 React 前端（apps/play/index.html）。
 * 这个页面只在 Worker 直接运行、没有绑定静态资源时出现，用于提示配置问题；
 * 后端的 `/api/*` 与 WebSocket 仍然可用。
 */
const FALLBACK_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Vultro</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #080a0d; color: #eef3f8; font: 15px/1.7 system-ui, sans-serif; }
    main { max-width: 560px; padding: 32px; border: 1px solid #262d36; border-radius: 16px; background: #14181d; }
    h1 { margin: 0 0 12px; font-size: 22px; }
    p { margin: 0 0 12px; color: #8b98a5; }
    code { color: #fdba74; }
  </style>
</head>
<body>
  <main>
    <h1>Vultro</h1>
    <p>前端静态资源没有正确绑定。请确认 <code>apps/play/index.html</code> 已构建，并在 <code>cloudflare.config.ts</code> 中启用 Assets。</p>
    <p>后端 API 仍然可用：<code>POST /api/query</code>、<code>POST /api/mutation</code>、<code>WS /api/&lt;version&gt;/sync</code>。</p>
  </main>
</body>
</html>`;
