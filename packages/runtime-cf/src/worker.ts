import type { DurableObjectNamespaceLike, RuntimeEnv } from "./platform.ts";
import {
  DEFAULT_SYNC_SHARDS,
  resolveSyncRegions,
  resolveSyncRouting,
  resolveSyncShardCount,
  resolveSyncShardMapFromEnv,
  selectSyncShard,
  selectSyncShardFromMap,
  syncShardName,
  syncShardRegion,
  type SyncRegionHint,
  type SyncRoutingConfig,
} from "@vultro/core";

/**
 * ============================================================================
 * Worker 入口
 * ============================================================================
 *
 * 路由规则：
 * - `WS /api/<clientVersion>/sync` -> VultroSyncDO（按 `?shard=` 或客户端哈希选 shard）
 * - `POST /api/query|mutation|action|function` -> VultroDO
 * - `GET /health` -> VultroDO（诊断用）
 * - `GET /` -> 静态资源缺失时的兜底页（正常由 Cloudflare Assets 服务 React）
 *
 * 注意：
 * - `VultroDO` 的 `/internal/*` 路由只允许 `VultroSyncDO` 通过 DO binding
 *   直接调用，**不会**在 Worker 层暴露，避免客户端绕过 public/internal 检查。
 * - Worker 本身不持有数据库，所有状态都在 Durable Object 中，
 *   因此 Worker 可以水平扩展，事务仍然由单个 VultroDO 串行化。
 */
export function createRuntimeWorker(
  defaultShards = DEFAULT_SYNC_SHARDS,
  defaultRegions: readonly SyncRegionHint[] = [],
  defaultRouting: SyncRoutingConfig = {},
  /** 路由前缀，例如 `"/v"`；空串表示不加前缀。 */
  prefix = "",
) {
  // 规范化一次即可：`v` / `/v` / `/v/` 都变成 `/v`。
  const routePrefix = normalizePrefix(prefix);

  return {
    async fetch(request: Request, env: RuntimeEnv, _ctx?: unknown): Promise<Response> {
      // 先剥离路由前缀，再做后续的所有匹配。
      //
      // 只重写**进入 Worker 时的路径**，转发给 DO 的是剥掉前缀的原始路径，
      // 所以内核完全不知道前缀的存在——Convex 客户端协议、`/_storage/*`、
      // 系统 UDF 都不需要改。这也是「不修改内部路径」的含义。
      if (routePrefix) {
        const prefixed = stripPrefix(request, routePrefix);
        if (!prefixed) {
          // 不在前缀下：交给调用方的其他路由（静态资源 / 404）。
          return new Response("Not found", { status: 404 });
        }
        request = prefixed;
      }

      // 折叠重复的起始斜杠。
      //
      // 官方 dashboard 用字符串拼接请求地址（`deploymentUrl + "/api/shapes2"`），
      // 用户填带尾斜杠的 deployment URL 时会得到 `//api/...`。若不规范化，
      // 下面的 `startsWith("/api/")` 不会命中，请求会落到静态资源而不是 Worker。
      {
        const probe = new URL(request.url);
        if (probe.pathname.startsWith("//")) {
          probe.pathname = probe.pathname.replace(/^\/{2,}/, "/");
          request = new Request(probe, request);
        }
      }
      const url = new URL(request.url);
      const shardCount = resolveSyncShardCount(env.VULTRO_SYNC_SHARDS, defaultShards);
      const regions = resolveSyncRegions(env.VULTRO_SYNC_REGIONS, defaultRegions);
      const routing = resolveSyncRouting(env, defaultRouting);

      // WebSocket 同步：Convex 客户端固定连接 /api/<version>/sync。
      if (url.pathname === "/sync" || url.pathname.endsWith("/sync")) {
        const namespace = env.VULTRO_SYNC_DO as DurableObjectNamespaceLike | undefined;
        if (!namespace) {
          return jsonError("VULTRO_SYNC_DO binding is missing", 500);
        }
        const target = await resolveSyncTarget(
          request,
          env,
          shardCount,
          regions,
          routing,
        );
        const headers = new Headers(request.headers);
        headers.set("x-vultro-sync-shard", String(target.shard));
        if (target.region) headers.set("x-vultro-sync-region", target.region);
        const routed = new Request(request, { headers });
        return namespace
          .get(namespace.idFromName(target.name), {
            ...(target.region ? { locationHint: target.region } : {}),
          })
          .fetch(routed);
      }

      // 直接探活指定 shard；VultroDO 的 dashboard 也会 fan-out 到所有 shard。
      if (url.pathname === "/_sync/health") {
        const namespace = env.VULTRO_SYNC_DO as DurableObjectNamespaceLike | undefined;
        if (!namespace) {
          return jsonError("VULTRO_SYNC_DO binding is missing", 500);
        }
        const target = await resolveSyncTarget(
          request,
          env,
          shardCount,
          regions,
          routing,
        );
        const headers = new Headers(request.headers);
        headers.set("x-vultro-sync-shard", String(target.shard));
        if (target.region) headers.set("x-vultro-sync-region", target.region);
        return namespace
          .get(namespace.idFromName(target.name), {
            ...(target.region ? { locationHint: target.region } : {}),
          })
          .fetch(new Request("https://sync.internal/health", { headers }));
      }

      // 公开 HTTP API 与诊断路由交给事务 DO。
      // `/_dashboard/*` 也转发过去，由内核返回明确的 404 JSON
      // （旧的自建 dashboard API 已删除，避免被 SPA fallback 吞掉）。
      // 注意：`/internal/*` 不在这里转发，只有 SyncDO 能通过 DO binding 访问。
      if (
        url.pathname.startsWith("/api/") ||
        url.pathname === "/_dashboard" ||
        url.pathname.startsWith("/_dashboard/") ||
        url.pathname.startsWith("/_storage/") ||
        url.pathname.startsWith("/_http/") ||
        url.pathname === "/_http" ||
        // deployment 签发的 JWT 公钥（Convex Auth 客户端 / 其他实例验签用）。
        url.pathname.startsWith("/.well-known/") ||
        isSettingsApiPath(url.pathname) ||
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

/**
 * 把前缀规范成 `/xxx` 形式。
 *
 * 接受 `"v"` / `"/v"` / `"/v/"` 三种写法，统一成 `/v`；空串原样返回。
 */
function normalizePrefix(prefix: string): string {
  const trimmed = prefix.trim().replace(/^\/+|\/+$/g, "");
  return trimmed ? `/${trimmed}` : "";
}

/**
 * 从请求路径里剥掉前缀，返回**新路径**的 Request。
 *
 * 前缀不匹配时返回 `null`，由调用方决定怎么处理（当前是 404）。
 * 只改 pathname，保留 method / headers / body，DO 那边看到的与直接访问
 * 原始路径完全一致。
 */
function stripPrefix(request: Request, prefix: string): Request | null {
  const url = new URL(request.url);
  // 精确匹配 `/v`，或 `/v/` 开头（避免 `/version` 被误判成 `/v` 下的路径）。
  if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) {
    return null;
  }
  url.pathname = url.pathname.slice(prefix.length) || "/";
  return new Request(url, request);
}

/** 解析 global-auto map 或静态拓扑，返回最终路由目标。 */
async function resolveSyncTarget(
  request: Request,
  env: RuntimeEnv,
  shardCount: number,
  regions: readonly SyncRegionHint[],
  routing: SyncRoutingConfig,
): Promise<{ shard: number; name: string; region?: SyncRegionHint }> {
  const map = await resolveSyncShardMapFromEnv(env as Record<string, unknown>);
  if (map) {
    const entry = selectSyncShardFromMap(request, map, routing);
    return {
      shard: entry.shard,
      name: entry.name,
      ...(entry.region ? { region: entry.region } : {}),
    };
  }
  const shard = selectSyncShard(request, shardCount, regions, routing);
  const region = syncShardRegion(regions, shard);
  return {
    shard,
    name: syncShardName(shard),
    ...(region ? { region } : {}),
  };
}

/** 与 http.ts 保持一致：官方 dashboard 根路径 API 转发给 VultroDO。 */
function isSettingsApiPath(pathname: string): boolean {
  const path = pathname.replace(/^\/api\/v1(?=\/|$)/, "");
  return (
    path === "/pause_deployment" ||
    path === "/unpause_deployment" ||
    path === "/list_usage_limits" ||
    path === "/get_current_usage" ||
    path === "/create_usage_limit" ||
    path.startsWith("/update_usage_limit/") ||
    path.startsWith("/delete_usage_limit/") ||
    path === "/create_log_stream" ||
    path.startsWith("/update_log_stream/") ||
    path.startsWith("/delete_log_stream/") ||
    path.startsWith("/data/")
  );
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
