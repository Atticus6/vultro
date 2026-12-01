import { DashboardService, type DashboardOptions } from "./dashboard.ts";
import type { Runtime } from "./runtime.ts";
import type { Doc } from "./database.ts";
import { shapesJson, validatorJson } from "./system.ts";
import { currentUsageFromLogs, type UsageLimitConfig } from "./usage-limits.ts";
import { convexToJson, jsonToConvex, serializeError } from "./values.ts";
import { encodeU64 } from "./sync-protocol.ts";

/**
 * ============================================================================
 * Convex HTTP API
 * ============================================================================
 *
 * 官方 `ConvexHttpClient` 的请求格式：
 *
 *   POST /api/query
 *   {
 *     "path": "messages:list",
 *     "format": "convex_encoded_json",
 *     "args": [{ ...convexToJson(args) }]
 *   }
 *
 * 成功响应：
 *
 *   { "status": "success", "value": <convex_encoded_json>, "logLines": [] }
 *
 * 失败响应：
 *
 *   { "status": "error", "errorMessage": "...", "errorData": <encoded>, "logLines": [] }
 *
 * 这里还额外提供内部路由，供 SyncDO（WebSocket 层）调用：
 *   - POST /internal/query
 *   - POST /internal/mutation
 *   - POST /internal/action
 *   - POST /internal/query-batch
 *   - GET  /internal/version
 *
 * 内部路由不经过公开/内部函数检查，因为 SyncDO 代表已经建立连接的客户端；
 * 公开 HTTP 路由仍会拒绝 internal 函数。
 */

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, convex-client",
  "access-control-expose-headers": "content-type",
};

interface ApiRequestBody {
  path?: string;
  args?: unknown;
  format?: string;
  /** 组件路径，例如 `counter`；由 Convex 客户端在组件函数引用上携带。 */
  componentPath?: string;
  /** 仅 /internal/* 使用：SyncDO 验签后的身份。 */
  identity?: unknown;
}

export interface HttpApiOptions {
  /** 直接注入 DashboardService（高级用法）。 */
  dashboard?: DashboardService;
  /** 或者只传 dashboard 配置，由这里创建。 */
  dashboardOptions?: DashboardOptions;
  /**
   * dashboard 的 admin token。设置后 `Authorization: Convex <token>` 才能
   * 调用 `_system/frontend/*` 系统 UDF；未设置时只允许 localhost。
   */
  adminToken?: string;
}

export interface HttpApi {
  (request: Request): Promise<Response>;
}

export function createHttpApi(runtime: Runtime, options: HttpApiOptions = {}): HttpApi {
  const dashboard =
    options.dashboard ?? new DashboardService(runtime, options.dashboardOptions);

  return async function handle(request: Request): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);

    // 本地 dashboard 与 API 路由分开：页面/探针不要求认证，
    // 具体数据与写操作在 DashboardService 内部检查 token / read-only。
    if (url.pathname === "/_dashboard" || url.pathname.startsWith("/_dashboard/")) {
      return dashboard.handle(request);
    }

    // 官方 dashboard 的 Deployment Settings / Integrations 平台 API。
    if (isSettingsApiPath(url.pathname)) {
      if (!isSettingsRequest(request, options.adminToken)) {
        return json({ message: "Permission denied" }, 403);
      }
      return await handleSettingsApi(request, runtime, url);
    }

    // 官方 dashboard 的 json_schemas：Settings / S3 导出用它列出表。
    if (url.pathname === "/api/json_schemas") {
      if (!isSystemRequest(request, options.adminToken)) {
        return json({ message: "Permission denied" }, 403);
      }
      const byComponent = url.searchParams.get("byComponent") === "true";
      const schemasFor = (target: Runtime): Record<string, unknown> =>
        Object.fromEntries(
          [...target.schema.tables.values()].map((table) => [
            table.name,
            validatorJson(table.validator),
          ]),
        );
      if (!byComponent) return json(schemasFor(runtime));
      const result: Record<string, unknown> = { "": schemasFor(runtime) };
      const walk = (owner: Runtime, prefix: string): void => {
        for (const [name, component] of owner.components) {
          const path = prefix ? `${prefix}.${name}` : name;
          result[path] = schemasFor(component);
          walk(component, path);
        }
      };
      walk(runtime, "");
      return json(result);
    }

    // 官方 dashboard 的 shapes2：Data / Schema 页用它生成建议 schema。
    if (url.pathname === "/api/shapes2") {
      if (!isSystemRequest(request, options.adminToken)) {
        return json({ message: "Permission denied" }, 403);
      }
      const componentName = url.searchParams.get("component") ?? "";
      const target = componentName ? runtime.components.get(componentName) : runtime;
      return json(target ? shapesJson(target) : {});
    }

    // 函数调用 / 日志 usage 汇总，Dashboard 与运维脚本共用。
    if (url.pathname === "/api/usage") {
      if (!isSystemRequest(request, options.adminToken)) {
        return json({ message: "Permission denied" }, 403);
      }
      return json({ ok: true, ...runtime.usageStats(500) });
    }

    // 官方 dashboard 的 app metrics / 日志流接口。
    if (url.pathname.startsWith("/api/app_metrics/")) {
      if (!isSystemRequest(request, options.adminToken)) {
        return json({ message: "Permission denied" }, 403);
      }
      return handleAppMetrics(request, runtime, url);
    }

    // 文件存储：上传地址由 ctx.storage.generateUploadUrl() 生成，
    // 下载地址由 ctx.storage.getUrl() 返回。两者都直接访问 DO。
    if (url.pathname === "/_storage/upload") {
      return await runtime.handleStorageUpload(
        request,
        url.searchParams.get("token") ?? "",
      );
    }
    if (url.pathname.startsWith("/_storage/file/")) {
      const storageId = decodeURIComponent(url.pathname.slice("/_storage/file/".length));
      return runtime.handleStorageDownload(
        storageId,
        url.searchParams.get("component") ?? undefined,
      );
    }

    // convex/http.ts 里声明的自定义 HTTP action。
    // 预留路径（API / dashboard / storage / health）仍然由内核处理。
    const reserved =
      url.pathname.startsWith("/api/") ||
      url.pathname.startsWith("/_dashboard") ||
      url.pathname.startsWith("/_storage/") ||
      url.pathname === "/health";
    if (!reserved) {
      const match = runtime.lookupHttpAction(url.pathname, request.method);
      if (match) return await runtime.runHttpAction(match, request);
    }

    // 公开 HTTP API 统一解析 Bearer token；无效 token 直接 401，
    // 不会带着匿名身份继续执行函数。
    const publicApi =
      url.pathname === "/api/query" ||
      url.pathname === "/api/query_at_ts" ||
      url.pathname === "/api/mutation" ||
      url.pathname === "/api/action" ||
      url.pathname === "/api/function";
    let identity: unknown;
    if (publicApi) {
      const auth = await authenticateRequest(request, runtime);
      if (auth.error) return auth.error;
      identity = auth.identity;
    }
    const allowSystem = isSystemRequest(request, options.adminToken);

    try {
      switch (url.pathname) {
        case "/api/query":
        case "/api/query_at_ts":
          return await handleQuery(request, runtime, identity, allowSystem);
        case "/api/mutation":
          return await handleMutation(request, runtime, {
            public: true,
            identity,
            allowSystem,
          });
        case "/api/action":
          return await handleAction(request, runtime, {
            public: true,
            identity,
            allowSystem,
          });
        case "/api/function":
          return await handleFunction(request, runtime, identity, allowSystem);
        case "/api/query_ts":
          return json({ ts: encodeU64(runtime.version) });
        // Convex 自托管 dashboard 在登录时先探测这个接口。
        // 返回空的 allowedOps 表示「可以连接，但没有细粒度操作白名单」；
        // 真正的写权限仍然由 dashboard 自己的 admin token / read-only 控制。
        case "/api/check_admin_key":
          return json({ allowedOps: [], isReadOnly: false });
        case "/internal/query":
          return await handleQuery(request, runtime);
        case "/internal/mutation":
          return await handleMutation(request, runtime, { public: false });
        case "/internal/action":
          return await handleAction(request, runtime, { public: false });
        // SyncDO 代表已经建立连接的客户端：仍然强制 public，但允许携带
        // 经过 JWT 验签后的 identity（外部 HTTP 无法访问 /internal/*）。
        case "/internal/public-mutation":
          return await handleMutation(request, runtime, {
            public: true,
            trustBodyIdentity: true,
            trustBodyAllowSystem: true,
          });
        case "/internal/public-action":
          return await handleAction(request, runtime, {
            public: true,
            trustBodyIdentity: true,
            trustBodyAllowSystem: true,
          });
        case "/internal/authenticate": {
          const body = (await parseBody(request)) as { token?: unknown };
          const token = typeof body.token === "string" ? body.token : undefined;
          return json({
            identity: await runtime.authenticate(token),
            authEnabled: runtime.authEnabled,
          });
        }
        case "/internal/query-batch":
          return await handleQueryBatch(request, runtime);
        case "/internal/version":
          return json({ version: runtime.version, ts: encodeU64(runtime.version) });
        // isolated UDF worker 的远程文档存储接口。只允许 Worker 内部 service
        // binding 访问，Worker 默认路由不会暴露 /internal/*。
        case "/internal/store/get": {
          const body = (await parseBody(request)) as { table?: string; id?: string };
          const table = runtime.store.getTable(String(body.table));
          const store = runtime.store as unknown as {
            getAsync?: (table: unknown, id: string) => Promise<Doc | null>;
            get?: (table: unknown, id: string) => Doc | null;
          };
          const doc = store.getAsync
            ? await store.getAsync(table, String(body.id))
            : store.get?.(table, String(body.id)) ?? null;
          return json({ doc });
        }
        case "/internal/store/scan": {
          const body = (await parseBody(request)) as { table?: string };
          const table = runtime.store.getTable(String(body.table));
          const store = runtime.store as unknown as {
            scanAsync?: (table: unknown) => Promise<Doc[]>;
            scan?: (table: unknown) => Doc[];
          };
          const docs = store.scanAsync
            ? await store.scanAsync(table)
            : store.scan?.(table) ?? [];
          return json({ docs });
        }
        case "/internal/store/commit": {
          const body = (await parseBody(request)) as {
            writes?: Iterable<unknown>;
            timestamp?: number;
          };
          const store = runtime.store as unknown as {
            commitAsync?: (writes: Iterable<unknown>, timestamp: number) => Promise<void>;
            commit?: (writes: Iterable<unknown>, timestamp: number) => void;
            commitTs?: number;
          };
          const timestamp = Number(body.timestamp ?? Date.now());
          if (store.commitAsync) {
            await store.commitAsync(body.writes ?? [], timestamp);
          } else {
            store.commit?.(body.writes ?? [], timestamp);
          }
          return json({ version: store.commitTs ?? runtime.version });
        }
        case "/internal/store/search": {
          const body = (await parseBody(request)) as {
            table?: string;
            index?: string;
            tokens?: string[];
            filters?: Array<{ field: string; valueJson: string }>;
          };
          const table = runtime.store.getTable(String(body.table));
          const index = table.searchIndexes?.get(String(body.index));
          if (!index) return json({ error: "Search index not found" }, 404);
          const store = runtime.store as unknown as {
            searchDocIds?: (
              table: unknown,
              index: unknown,
              tokens: string[],
              filters: Array<{ field: string; valueJson: string }>,
            ) => Set<string> | null | Promise<Set<string> | null>;
          };
          const result = await store.searchDocIds?.(
            table,
            index,
            body.tokens ?? [],
            body.filters ?? [],
          );
          return json({ ids: result ? [...result] : null });
        }
        case "/internal/store/vector": {
          const body = (await parseBody(request)) as { table?: string; index?: string };
          const table = runtime.store.getTable(String(body.table));
          const index = table.vectorIndexes?.get(String(body.index));
          if (!index) return json({ error: "Vector index not found" }, 404);
          const store = runtime.store as unknown as {
            vectorEntries?: (
              table: unknown,
              index: unknown,
            ) => Array<{ docId: string; vector: number[]; bytes: number }> | null | Promise<Array<{ docId: string; vector: number[]; bytes: number }> | null>;
          };
          const entries = await store.vectorEntries?.(table, index);
          return json({ entries: entries ?? null });
        }
        case "/internal/store/next-commit": {
          const store = runtime.store as unknown as { nextCommitTs?: () => number };
          return json({ version: store.nextCommitTs?.() ?? runtime.version });
        }
        case "/internal/storage/store": {
          const body = (await parseBody(request)) as {
            data?: string;
            contentType?: string;
          };
          const bytes = Uint8Array.from(atob(String(body.data ?? "")), (char) =>
            char.charCodeAt(0),
          );
          const storageId = await runtime.storage.store(bytes, {
            ...(body.contentType ? { contentType: body.contentType } : {}),
          });
          return json({ storageId });
        }
        case "/internal/storage/get": {
          const body = (await parseBody(request)) as { storageId?: string };
          const bytes = await runtime.storage.get(String(body.storageId));
          if (!bytes) return json({ data: null });
          let binary = "";
          for (const byte of bytes) binary += String.fromCharCode(byte);
          return json({ data: btoa(binary) });
        }
        case "/internal/storage/metadata": {
          const body = (await parseBody(request)) as { storageId?: string };
          return json({
            metadata: runtime.storage.getMetadata(String(body.storageId)),
          });
        }
        case "/internal/storage/url": {
          const body = (await parseBody(request)) as { storageId?: string };
          return json({
            url: await runtime.storage.getUrl(String(body.storageId)),
          });
        }
        case "/internal/storage/delete": {
          const body = (await parseBody(request)) as { storageId?: string };
          await runtime.storage.delete(String(body.storageId));
          return json({ ok: true });
        }
        case "/internal/storage/upload-url": {
          return json({ url: await runtime.storage.generateUploadUrl() });
        }
        case "/internal/scheduler/run-at": {
          const body = (await parseBody(request)) as {
            path?: string;
            args?: Record<string, unknown>;
            runAt?: number;
            kind?: "mutation" | "action";
          };
          const id = await runtime.scheduleRemoteJob(
            String(body.path),
            body.args ?? {},
            Number(body.runAt),
            body.kind,
          );
          return json({ id });
        }
        case "/internal/scheduler/cancel": {
          const body = (await parseBody(request)) as { id?: string };
          await runtime.cancelRemoteJob(String(body.id));
          return json({ ok: true });
        }
        case "/health":
          return json({
            ok: true,
            version: runtime.version,
            functions: runtime.registry.list().map((fn) => ({
              path: fn.path,
              kind: fn.kind,
              public: fn.isPublic,
            })),
          });
        default:
          return json({ error: `Unknown route: ${url.pathname}` }, 404);
      }
    } catch (error) {
      // 未捕获的框架错误（JSON 解析、路由等）返回 400，
      // 用户函数的错误在下面各自的 handler 中转换成 Convex 错误格式。
      return json(
        { status: "error", errorMessage: errorMessage(error), logLines: [] },
        400,
      );
    }
  };
}

/**
 * 官方 dashboard 的 app_metrics 接口。
 *
 * 真正的指标聚合（P50/P99、缓存命中率等）属于托管平台能力；这里提供
 * Logs 页需要的实时日志流，以及 Health 页调用到的接口的稳定空响应，
 * 避免 dashboard 因 404 一直报错。
 */
function handleAppMetrics(request: Request, runtime: Runtime, url: URL): Response {
  if (url.pathname === "/api/app_metrics/stream_function_logs") {
    const cursor = Number(url.searchParams.get("cursor") ?? 0);
    const entries = runtime
      .getAllExecutionLogs(5000)
      .filter((entry) => entry.at > (Number.isFinite(cursor) ? cursor : 0))
      .sort((a, b) => a.at - b.at || a.id - b.id)
      .map((entry) => ({
        kind: "Completion",
        componentPath: entry.component,
        identifier: entry.path,
        udfType:
          entry.kind === "query"
            ? "Query"
            : entry.kind === "mutation"
              ? "Mutation"
              : "Action",
        arguments: entry.args ?? [],
        logLines: entry.logLines,
        timestamp: Math.floor(entry.at / 1000),
        success: null,
        error: entry.error ?? null,
        cachedResult: false,
        executionTime: entry.durationMs / 1000,
        requestId: `log_${entry.id}`,
        executionId: `log_${entry.id}`,
        returnBytes: entry.returnBytes ?? 0,
        caller: entry.caller,
        environment: "isolate",
        identityType: entry.identityType,
        usageStats: entry.usageStats,
        parentExecutionId: null,
        executionTimestamp: Math.floor(entry.at / 1000),
      }));
    const latest = entries.length > 0 ? Math.max(...entries.map((entry) => entry.timestamp * 1000)) : 0;
    return json({ entries, newCursor: Math.max(Date.now(), latest) });
  }

  if (url.pathname === "/api/app_metrics/scheduled_job_lag") {
    return json(emptyTimeseries(url));
  }

  if (url.pathname === "/api/app_metrics/function_concurrency") {
    return json({});
  }

  // top-k / heatmap / latency 等图表接口：返回空数据，dashboard 会显示暂无数据。
  return json([]);
}

/** 根据 window 参数生成一条全 0 的时间序列。 */
function emptyTimeseries(url: URL): Array<[unknown, number]> {
  let start = Date.now() - 60 * 60 * 1000;
  let end = Date.now();
  let count = 60;
  try {
    const window = JSON.parse(url.searchParams.get("window") ?? "{}") as {
      start?: { secs_since_epoch?: number; nanos_since_epoch?: number };
      end?: { secs_since_epoch?: number; nanos_since_epoch?: number };
      num_buckets?: number;
    };
    if (typeof window.start?.secs_since_epoch === "number") {
      start =
        window.start.secs_since_epoch * 1000 +
        (window.start.nanos_since_epoch ?? 0) / 1_000_000;
    }
    if (typeof window.end?.secs_since_epoch === "number") {
      end =
        window.end.secs_since_epoch * 1000 +
        (window.end.nanos_since_epoch ?? 0) / 1_000_000;
    }
    if (typeof window.num_buckets === "number" && window.num_buckets > 0) {
      count = Math.min(Math.max(Math.floor(window.num_buckets), 1), 200);
    }
  } catch {
    // 使用默认窗口。
  }
  const step = Math.max(1, (end - start) / count);
  return Array.from({ length: count }, (_, index) => {
    const time = start + step * index;
    return [
      {
        secs_since_epoch: Math.floor(time / 1000),
        nanos_since_epoch: Math.floor((time % 1000) * 1_000_000),
      },
      0,
    ];
  });
}

/**
 * 解析 `Authorization: Bearer <jwt>`。
 *
 * 没有 header 时按匿名处理；有 header 但验签失败时返回 401。
 */
function isLocalHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "0.0.0.0" ||
    hostname === "::1" ||
    hostname.endsWith(".localhost")
  );
}

/**
 * 判断请求是否可以调用 `_system/frontend/*`。
 *
 * 官方 dashboard 使用 `Authorization: Convex <admin key>`；本地开发没有
 * 配置 token 时只允许 localhost，避免公网请求直接读取系统 UDF。
 */
/** 官方 dashboard 在 deployment 根路径上调用的设置 / 集成 API。 */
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

/**
 * 最小平台 API 兼容层。
 *
 * 官方 dashboard 的 General / Usage Limits / Integrations 页会直接请求
 * deployment 根路径（不是 `_system/frontend/*`）。自托管版没有 Convex
 * Cloud 的计费 / 集成后端，这里返回稳定的空数据或成功响应，让页面可以
 * 正常打开而不是 toast 报错。
 */
async function handleSettingsApi(
  request: Request,
  runtime: Runtime,
  url: URL,
): Promise<Response> {
  const path = url.pathname.replace(/^\/api\/v1(?=\/|$)/, "");
  if (path === "/list_usage_limits") {
    return json({ usageLimits: runtime.usageLimits.list() });
  }
  if (path === "/get_current_usage") {
    return json({
      metrics: currentUsageFromLogs(runtime.getAllExecutionLogs(5000)),
      seedStatus: "complete",
    });
  }
  if (path === "/pause_deployment" || path === "/unpause_deployment") {
    return json({ ok: true });
  }
  if (path === "/create_usage_limit") {
    const config = await readUsageLimitConfig(request);
    return json(await runtime.usageLimits.create(config));
  }
  if (path.startsWith("/update_usage_limit/")) {
    const id = decodeURIComponent(path.slice("/update_usage_limit/".length));
    const config = await readUsageLimitConfig(request);
    const updated = await runtime.usageLimits.update(id, config);
    return updated
      ? json(updated)
      : json({ code: "NotFound", message: "Usage limit not found" }, 404);
  }
  if (path.startsWith("/delete_usage_limit/")) {
    const id = decodeURIComponent(path.slice("/delete_usage_limit/".length));
    const removed = await runtime.usageLimits.remove(id);
    return removed
      ? json({ ok: true })
      : json({ code: "NotFound", message: "Usage limit not found" }, 404);
  }
  if (
    path === "/create_log_stream" ||
    path.startsWith("/update_log_stream/") ||
    path.startsWith("/delete_log_stream/")
  ) {
    return json({ ok: true });
  }
  if (path === "/data/list_active_syncs") return json({ syncs: [] });
  return json({ ok: true });
}

/** 解析 usage limit 请求体；非法字段直接返回 400 由调用方处理。 */
async function readUsageLimitConfig(request: Request): Promise<UsageLimitConfig> {
  const body = (await request.json().catch(() => ({}))) as Partial<UsageLimitConfig>;
  const limit = Number(body.limit);
  if (!Number.isFinite(limit) || limit < 0) {
    throw new Error("Usage limit must be a non-negative number");
  }
  return {
    metric: (body.metric ?? "functionCalls") as UsageLimitConfig["metric"],
    window: body.window === "day" ? "day" : "month",
    limitType: body.limitType === "disable" ? "disable" : "warning",
    limit,
    enabled: body.enabled !== false,
  };
}

/**
 * 设置 / 集成 API 的鉴权。
 *
 * 官方 dashboard 可能发送 `Authorization: Bearer <admin key>`，而
 * `_system/frontend/*` 使用 `Convex <admin key>`；这里两者都接受。
 */
function isSettingsRequest(request: Request, adminToken?: string): boolean {
  const hostname = new URL(request.url).hostname;
  if (!adminToken) return isLocalHost(hostname);
  const auth = request.headers.get("authorization") ?? "";
  const key = auth.startsWith("Convex ")
    ? auth.slice("Convex ".length).trim()
    : auth.startsWith("Bearer ")
      ? auth.slice("Bearer ".length).trim()
      : "";
  const headerKey = request.headers.get("x-vultro-admin-key") ?? "";
  return key === adminToken || headerKey === adminToken;
}

function isSystemRequest(request: Request, adminToken?: string): boolean {
  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Convex ")) return false;
  const key = header.slice("Convex ".length).trim();
  if (adminToken) return key === adminToken;
  return isLocalHost(new URL(request.url).hostname);
}

async function authenticateRequest(
  request: Request,
  runtime: Runtime,
): Promise<{ identity?: unknown; error?: Response }> {
  if (!runtime.authEnabled) return {};
  const header = request.headers.get("authorization");
  if (!header) return {};
  // Convex 客户端 / 自托管 dashboard 使用 `Authorization: Convex <deploy key>`，
  // 那不是用户 JWT；只有 Bearer 才走 JWT 验签。
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match?.[1]) return {};
  const identity = await runtime.authenticate(match[1]);
  if (!identity) {
    return {
      error: json(
        { status: "error", errorMessage: "Invalid authentication token", logLines: [] },
        401,
      ),
    };
  }
  return { identity };
}

async function handleQuery(
  request: Request,
  runtime: Runtime,
  identity?: unknown,
  allowSystem = false,
): Promise<Response> {
  const body = await parseBody(request);
  const path = requirePath(body);
  const args = decodeArgs(body.args);
  const componentPath = typeof body.componentPath === "string" ? body.componentPath : "";
  try {
    const { result, logLines } = componentPath
      ? await runtime.runComponentQuery(componentPath, path, args, {
          identity,
          allowSystem,
        })
      : await runtime.runPublicQuery(path, args, { identity, allowSystem });
    return json({ status: "success", value: convexToJson(result), logLines });
  } catch (error) {
    return udfError(error);
  }
}

async function handleMutation(
  request: Request,
  runtime: Runtime,
  options: {
    public: boolean;
    identity?: unknown;
    allowSystem?: boolean;
    trustBodyIdentity?: boolean;
    trustBodyAllowSystem?: boolean;
  },
): Promise<Response> {
  const body = await parseBody(request);
  const path = requirePath(body);
  const args = decodeArgs(body.args);
  const identity = options.trustBodyIdentity ? body.identity : options.identity;
  const allowSystem = options.trustBodyAllowSystem
    ? Boolean((body as { allowSystem?: unknown }).allowSystem)
    : options.allowSystem;
  const componentPath = typeof body.componentPath === "string" ? body.componentPath : "";
  // SyncDO 自己会广播 transition，因此内部 mutation 可以要求不重复通知。
  const notify = request.headers.get("x-vultro-notify") !== "false";
  try {
    const { result, version, logLines } = options.public
      ? componentPath
        ? await runtime.runComponentMutation(componentPath, path, args, {
            notify,
            identity,
            allowSystem,
          })
        : await runtime.runPublicMutation(path, args, {
            notify,
            identity,
            allowSystem,
          })
      : await runtime.runMutation(path, args, { notify, identity });
    return json({
      status: "success",
      value: convexToJson(result),
      version,
      logLines,
    });
  } catch (error) {
    return udfError(error);
  }
}

async function handleAction(
  request: Request,
  runtime: Runtime,
  options: {
    public: boolean;
    identity?: unknown;
    allowSystem?: boolean;
    trustBodyIdentity?: boolean;
    trustBodyAllowSystem?: boolean;
  },
): Promise<Response> {
  const body = await parseBody(request);
  const path = requirePath(body);
  const args = decodeArgs(body.args);
  const identity = options.trustBodyIdentity ? body.identity : options.identity;
  const allowSystem = options.trustBodyAllowSystem
    ? Boolean((body as { allowSystem?: unknown }).allowSystem)
    : options.allowSystem;
  const componentPath = typeof body.componentPath === "string" ? body.componentPath : "";
  try {
    const { result, logLines } = options.public
      ? componentPath
        ? await runtime.runComponentAction(componentPath, path, args, {
            identity,
            allowSystem,
          })
        : await runtime.runPublicAction(path, args, { identity, allowSystem })
      : await runtime.runAction(path, args, { identity });
    return json({ status: "success", value: convexToJson(result), logLines });
  } catch (error) {
    return udfError(error);
  }
}

/** `/api/function` 的 args 是单个编码对象，而不是数组。 */
async function handleFunction(
  request: Request,
  runtime: Runtime,
  identity?: unknown,
  allowSystem = false,
): Promise<Response> {
  const body = await parseBody(request);
  const path = requirePath(body);
  const args = decodeArgs(body.args, true);
  const componentPath = typeof body.componentPath === "string" ? body.componentPath : "";
  try {
    const target = componentPath ? runtime.component(componentPath) : runtime;
    if (!target) throw new Error(`Component "${componentPath}" is not mounted`);
    const fn = target.registry.require(path);
    const result =
      fn.kind === "query"
        ? await target.runPublicQuery(path, args, { identity, allowSystem })
        : fn.kind === "mutation"
          ? await target.runPublicMutation(path, args, { identity, allowSystem })
          : await target.runPublicAction(path, args, { identity, allowSystem });
    return json({
      status: "success",
      value: convexToJson(result.result),
      logLines: result.logLines ?? [],
    });
  } catch (error) {
    return udfError(error);
  }
}

/**
 * 批量执行 query，供 SyncDO 在一个 commit 后刷新所有订阅。
 *
 * 返回结果中的 value 已经完成 Convex JSON 编码，SyncDO 可以直接放进
 * `QueryUpdated.value` 发给客户端。
 */
async function handleQueryBatch(request: Request, runtime: Runtime): Promise<Response> {
  const body = (await parseBody(request)) as {
    queries?: Array<{
      id: number;
      path: string;
      args?: unknown;
      componentPath?: string;
    }>;
    identity?: unknown;
    allowSystem?: boolean;
  };
  const queries = Array.isArray(body.queries) ? body.queries : [];

  // 把批量请求拆成「可执行」和「参数解码失败」两组。
  // 参数解码失败不应该阻止其他 query 刷新。
  const results: Array<Record<string, unknown> | undefined> = new Array(queries.length);
  const pending: Array<{
    index: number;
    id: number;
    path: string;
    args: Record<string, unknown>;
    componentPath?: string;
  }> = [];

  queries.forEach((query, index) => {
    try {
      pending.push({
        index,
        id: query.id,
        path: query.path,
        args: decodeArgs(query.args),
        ...(typeof query.componentPath === "string"
          ? { componentPath: query.componentPath }
          : {}),
      });
    } catch (error) {
      const serialized = serializeError(error);
      results[index] = {
        id: query.id,
        ok: false,
        errorMessage: serialized.errorMessage,
        errorData: serialized.errorData,
        logLines: [],
      };
    }
  });

  // 同一批 query 使用同一个只读事务，保证它们看到一致的快照。
  // `publicOnly: true` 再次阻止客户端通过伪造 udfPath 订阅 internal query。
  const appQueries = pending.filter((query) => !query.componentPath);
  const componentQueries = pending.filter((query) => query.componentPath);
  const appBatch = await runtime.runQueryBatch(
    appQueries.map((query) => ({
      path: query.path,
      args: query.args,
      publicOnly: true,
    })),
    { identity: body.identity, allowSystem: Boolean(body.allowSystem) },
  );
  const resultByIndex = new Map<number, (typeof appBatch)[number]>();
  appQueries.forEach((query, index) => {
    const result = appBatch[index];
    if (result) resultByIndex.set(query.index, result);
  });
  for (const query of componentQueries) {
    const target = runtime.component(query.componentPath!);
    const result = target
      ? (
          await target.runQueryBatch(
            [{ path: query.path, args: query.args, publicOnly: true }],
            { identity: body.identity, allowSystem: Boolean(body.allowSystem) },
          )
        )[0]
      : undefined;
    resultByIndex.set(
      query.index,
      result ?? { path: query.path, ok: false, error: new Error("Component not mounted") },
    );
  }

  pending.forEach((query) => {
    const result = resultByIndex.get(query.index)!;
    if (result.ok) {
      results[query.index] = {
        id: query.id,
        ok: true,
        value: convexToJson(result.result),
        logLines: [],
      };
    } else {
      const serialized = serializeError(result.error);
      results[query.index] = {
        id: query.id,
        ok: false,
        errorMessage: serialized.errorMessage,
        errorData: serialized.errorData,
        logLines: [],
      };
    }
  });

  return json({ results });
}

// ----------------------------------------------------------------------------
// 工具函数
// ----------------------------------------------------------------------------

async function parseBody(request: Request): Promise<ApiRequestBody> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    throw new Error("Request body must be valid JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Request body must be a JSON object");
  }
  return raw as ApiRequestBody;
}

function requirePath(body: ApiRequestBody): string {
  if (typeof body.path !== "string" || body.path.length === 0) {
    throw new Error("Request body is missing `path`");
  }
  return body.path;
}

/**
 * 解码 Convex 参数。
 *
 * 官方客户端把参数包在数组里：`args: [convexToJson(args)]`。
 * `/api/function` 则直接传编码对象。`asObject` 用来区分这两种情况。
 */
function decodeArgs(args: unknown, asObject = false): Record<string, unknown> {
  const value = asObject ? args : Array.isArray(args) ? args[0] : args;
  if (value === undefined || value === null) return {};
  const decoded = jsonToConvex(value);
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
    throw new Error("Function arguments must be an object");
  }
  return decoded as Record<string, unknown>;
}

function udfError(error: unknown): Response {
  const serialized = serializeError(error);
  return json(
    {
      status: "error",
      errorMessage: serialized.errorMessage,
      ...(serialized.errorData !== undefined ? { errorData: serialized.errorData } : {}),
      logLines: [],
    },
    560,
  );
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "content-type": "application/json; charset=utf-8" },
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
