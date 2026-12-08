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
 * Worker entry point
 * ============================================================================
 *
 * Routing rules:
 * - `WS /api/<clientVersion>/sync` -> VultroSyncDO (shard picked from `?shard=` or a
 *   client hash)
 * - `POST /api/query|mutation|action|function` -> VultroDO
 * - `GET /health` -> VultroDO (for diagnostics)
 * - `GET /` -> fallback page used when static assets are missing (Cloudflare Assets
 *   normally serves the React app)
 *
 * Notes:
 * - The `/internal/*` routes of `VultroDO` may only be called by `VultroSyncDO`
 *   through the DO binding and are **never** exposed at the Worker layer, so clients
 *   cannot bypass the public/internal checks.
 * - The Worker itself holds no database; all state lives in the Durable Objects, so
 *   the Worker scales horizontally while transactions are still serialized by a
 *   single VultroDO.
 */
export function createRuntimeWorker(
  defaultShards = DEFAULT_SYNC_SHARDS,
  defaultRegions: readonly SyncRegionHint[] = [],
  defaultRouting: SyncRoutingConfig = {},
  /** Route prefix, for example `"/v"`; an empty string means no prefix. */
  prefix = "",
) {
  // Normalization only has to happen once: `v` / `/v` / `/v/` all become `/v`.
  const routePrefix = normalizePrefix(prefix);

  return {
    async fetch(request: Request, env: RuntimeEnv, _ctx?: unknown): Promise<Response> {
      // Strip the route prefix first, then run every subsequent match.
      //
      // Only the **path entering the Worker** is rewritten; the DO receives the
      // original path minus the prefix, so the kernel never knows a prefix exists —
      // neither the Convex client protocol, `/_storage/*` nor the system UDFs need
      // changes. That is what "no internal path changes" means.
      if (routePrefix) {
        const prefixed = stripPrefix(request, routePrefix);
        if (!prefixed) {
          // Not under the prefix: hand it to the caller's other routes (static assets / 404).
          return new Response("Not found", { status: 404 });
        }
        request = prefixed;
      }

      // Collapse duplicated leading slashes.
      //
      // The official dashboard concatenates request URLs (`deploymentUrl + "/api/shapes2"`),
      // so a deployment URL with a trailing slash yields `//api/...`. Without
      // normalization the `startsWith("/api/")` checks below would miss and the
      // request would hit static assets instead of the Worker.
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

      // WebSocket sync: Convex clients always connect to /api/<version>/sync.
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

      // Probe a specific shard directly; the VultroDO dashboard also fans out to all shards.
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

      // Public HTTP API and diagnostic routes go to the transactional DO.
      // `/_dashboard/*` is forwarded too, so the kernel returns an explicit 404 JSON
      // (the old self-hosted dashboard API was removed; forwarding keeps it from being
      // swallowed by the SPA fallback).
      // Note: `/internal/*` is not forwarded here; only SyncDO can reach it through the
      // DO binding.
      if (
        url.pathname.startsWith("/api/") ||
        url.pathname === "/_dashboard" ||
        url.pathname.startsWith("/_dashboard/") ||
        url.pathname.startsWith("/_storage/") ||
        url.pathname.startsWith("/_http/") ||
        url.pathname === "/_http" ||
        // JWT public keys published by the deployment (used by Convex Auth clients and
        // other instances to verify signatures).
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
 * Normalizes a prefix into the `/xxx` form.
 *
 * Accepts `"v"` / `"/v"` / `"/v/"` and normalizes them to `/v`; an empty string is
 * returned unchanged.
 */
function normalizePrefix(prefix: string): string {
  const trimmed = prefix.trim().replace(/^\/+|\/+$/g, "");
  return trimmed ? `/${trimmed}` : "";
}

/**
 * Strips the prefix from the request path and returns a Request with the **new** path.
 *
 * Returns `null` when the prefix does not match and lets the caller decide what to do
 * (currently a 404). Only the pathname changes; method / headers / body are preserved,
 * so the DO sees exactly the same request as a direct hit on the unprefixed path.
 */
function stripPrefix(request: Request, prefix: string): Request | null {
  const url = new URL(request.url);
  // Exact `/v` match, or anything starting with `/v/` (so `/version` is not mistaken
  // for a path under `/v`).
  if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) {
    return null;
  }
  url.pathname = url.pathname.slice(prefix.length) || "/";
  return new Request(url, request);
}

/** Resolves the global-auto map or the static topology and returns the final route target. */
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

/** Matches http.ts: root-level official dashboard APIs are forwarded to VultroDO. */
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
 * Static-asset fallback page.
 *
 * In a normal deployment `/` is served by Cloudflare Assets as the React frontend
 * (apps/play/index.html). This page only appears when the Worker runs on its own
 * without static assets bound, and points at the configuration problem; the backend
 * `/api/*` and WebSocket endpoints still work.
 */
const FALLBACK_HTML = `<!doctype html>
<html lang="en">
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
    <p>Static frontend assets are not bound correctly. Make sure <code>apps/play/index.html</code> has been built and that Assets are enabled in <code>cloudflare.config.ts</code>.</p>
    <p>The backend API still works: <code>POST /api/query</code>, <code>POST /api/mutation</code>, <code>WS /api/&lt;version&gt;/sync</code>.</p>
  </main>
</body>
</html>`;
