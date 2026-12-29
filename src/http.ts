/**
 * ============================================================================
 * HTTP API（hono 实现）
 * ============================================================================
 *
 * 与 vultro 的接口集合对齐，路由层用 hono 的 Web 标准实现（Request -> Response）：
 *
 * - 客户端：`/api/query`、`/api/query_at_ts`、`/api/mutation`、`/api/action`、
 *   `/api/function`、`/api/run_test_function`；
 * - dashboard：`/api/json_schemas`、`/api/shapes2`、`/api/usage`、
 *   `/api/app_metrics/*`、`/api/query_ts`、`/api/check_admin_key`、
 *   `/.well-known/jwks.json`；
 * - 设置：`/pause_deployment`、`/list_usage_limits`、`/data/*` 等
 *   （含 `/api/v1` 前缀，空实现但形状与 vultro 一致）；
 * - 文件：`/api/storage/generate_upload_url`、`/_storage/upload`、
 *   `/_storage/file/:storageId`；
 * - `/_dashboard/*`、`/_http/*` 明确返回 404，避免被前端 SPA 吞掉。
 *
 * 与 vultro 的差异：`/internal/*` 不暴露（我们的 SyncEngine 直接调用 Engine，
 * 不经过 HTTP；公开这些路由反而会让它们从外网可达）。
 */

import { type Context, Hono } from "hono";

import {
  cacheHitPercentage,
  functionCallCountTopK,
  functionConcurrency,
  latencyPercentiles,
  parseMetricsWindow,
  readPercentiles,
  scheduledJobLag,
  selectMetricsLogs,
  udfRate,
  udfTypeOf,
} from "./app-metrics.ts";
import { Engine, normalizePathPrefix } from "./engine.ts";
import { encodeU64 } from "./protocol.ts";
import { schemaJson, shapesJson } from "./system.ts";
import { convexToJson, jsonToConvex, serializeError } from "./values.ts";

/** Convex UDF 错误的非标准状态码。 */
const UDF_ERROR_STATUS = 560;

/**
 * 全量放行 CORS。
 *
 * dashboard-embedded.vultro.app 以及任意自托管域名都直接使用浏览器 fetch +
 * WebSocket 连接部署，不经过 Worker 代理；管理员凭据在 Authorization 头里，
 * 不使用 Cookie，因此不需要 allow-credentials。
 */
const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers":
    "authorization, content-type, convex-client, x-flat-admin-key",
  "access-control-expose-headers": "content-type",
};

/** 每个请求的平台上下文（由平台适配层提供）。 */
export interface HttpRequestContext {
  /** 是否来自本机（平台根据真实 socket 地址判断，不能用 Host 头）。 */
  local?: boolean;
}

/**
 * Hono 的 bindings。
 *
 * 平台适配层用 `app.request(request, undefined, { local })` 把「是否本机」
 * 传进来；不能用 Host / X-Forwarded-For 之类可伪造的请求头判断。
 */
interface AppBindings {
  /** 是否来自本机（平台根据真实 socket 地址判断，不能用 Host 头）。 */
  local?: boolean;
}

/** 本模块内部统一使用的 Hono 上下文类型（`app.request` 注入的 bindings）。 */
type AppContext = Context<{ Bindings: AppBindings }>;

interface ApiRequestBody {
  path?: unknown;
  args?: unknown;
  format?: unknown;
  /** 组件函数路径（官方客户端对 `components.*` 的调用会带上）。 */
  componentPath?: unknown;
}

/** `createHttpHandler` 的选项。 */
export interface HttpHandlerOptions {
  /** API 前缀（例如 `/convex`）；默认使用 `engine.prefix`。 */
  prefix?: string;
}

/** 创建 HTTP 处理函数。 */
export function createHttpHandler(
  engine: Engine,
  options: HttpHandlerOptions = {},
): (request: Request, context?: HttpRequestContext) => Promise<Response> {
  const app = new Hono<{ Bindings: AppBindings }>();
  const prefix = normalizePathPrefix(options.prefix ?? engine.prefix);
  const route = (path: string) => `${prefix}${path}`;
  const system = (c: AppContext): boolean =>
    isSystemRequest(engine, c.req.raw, { local: c.env.local === true });

  // --------------------------------------------------------------------------
  // 基础 / dashboard 元信息
  // --------------------------------------------------------------------------

  // 根 `/health` 保留给平台探针；带前缀的版本供 deployment URL 使用。
  app.get("/health", (c) => c.json({ status: "ok", version: engine.version }));
  if (prefix) {
    app.get(route("/health"), (c) =>
      c.json({ status: "ok", version: engine.version }),
    );
  }
  app.get(route("/api/version"), (c) => c.json({ version: engine.version }));
  // 公开的签名公钥端点；flat 暂未实现 JWT 签发，返回空 key 集合。
  app.get(route("/.well-known/jwks.json"), () =>
    json(engine.convexAuth?.jwks ?? { keys: [] }, 200, {
      "cache-control": "public, max-age=300",
    }),
  );
  app.all(route("/api/query_ts"), () =>
    json({ ts: encodeU64(engine.version) }),
  );
  app.all(route("/api/check_admin_key"), () =>
    json({ allowedOps: [], isReadOnly: false }),
  );

  // --------------------------------------------------------------------------
  // 函数调用
  // --------------------------------------------------------------------------

  app.all(route("/api/query"), (c) =>
    handleFunctionCall(engine, c, "query", system(c)),
  );
  app.all(route("/api/query_at_ts"), (c) =>
    handleFunctionCall(engine, c, "query", system(c)),
  );
  app.all(route("/api/mutation"), (c) =>
    handleFunctionCall(engine, c, "mutation", system(c)),
  );
  app.all(route("/api/action"), (c) =>
    handleFunctionCall(engine, c, "action", system(c)),
  );
  app.all(route("/api/function"), (c) =>
    handleFunctionCall(engine, c, "function", system(c)),
  );
  app.post(route("/api/run_test_function"), (c) =>
    handleRunTestFunction(engine, c),
  );

  // --------------------------------------------------------------------------
  // dashboard 平台接口
  // --------------------------------------------------------------------------

  app.get(route("/api/json_schemas"), (c) => {
    if (!system(c)) return forbidden();
    return handleJsonSchemas(engine, c.req.url);
  });
  app.get(route("/api/shapes2"), (c) => {
    if (!system(c)) return forbidden();
    return json(shapesJson(engine.schema));
  });
  app.get(route("/api/usage"), (c) => {
    if (!system(c)) return forbidden();
    return json(usageSummary(engine));
  });
  app.all(route("/api/app_metrics/*"), (c) => {
    if (!system(c)) return forbidden();
    return handleAppMetrics(engine, c.req.url, prefix);
  });
  app.all(route("/api/app_metrics"), (c) =>
    system(c) ? json([]) : forbidden(),
  );

  // 设置类接口：与 vultro 一样的路径与返回形状（空实现）。
  app.use(async (c, next) => {
    let pathname = c.req.path;
    if (prefix && (pathname === prefix || pathname.startsWith(`${prefix}/`))) {
      pathname = pathname.slice(prefix.length) || "/";
    }
    const normalized = pathname.replace(/^\/api\/v1(?=\/|$)/, "");
    if (!isSettingsPath(normalized)) return next();
    const settingsAuth = isSettingsRequest(engine, c.req.raw, {
      local: c.env.local === true,
    });
    if (!settingsAuth) return forbidden();
    return handleSettings(normalized, engine, c);
  });

  // 旧 dashboard API：明确 404，避免被静态资源回退吞掉。
  app.all(route("/_dashboard"), () =>
    notFound("Dashboard API is not available"),
  );
  app.all(route("/_dashboard/*"), () =>
    notFound("Dashboard API is not available"),
  );

  // 用户 `convex/http.ts` 里声明的 HTTP actions。
  //
  // - `/_http<path>` 是稳定入口：与页面/SPA 共用同一个 server 时不会抢路由；
  // - 根路径上的直接匹配留给纯后端部署（见最后的 catch-all）。
  app.all(route("/_http"), (c) => handleHttpAction(engine, c, prefix));
  app.all(route("/_http/*"), (c) => handleHttpAction(engine, c, prefix));

  // --------------------------------------------------------------------------
  // 文件
  // --------------------------------------------------------------------------

  app.all(route("/api/storage/generate_upload_url"), async () =>
    json({ uploadUrl: await engine.storage.generateUploadUrl() }),
  );
  app.all(route("/_storage/upload"), (c) => handleUpload(engine, c));
  app.get(route("/_storage/file/*"), (c) => {
    const pathname = c.req.path;
    const storageId = decodeURIComponent(
      pathname.slice(route("/_storage/file/").length),
    );
    return handleDownload(engine, storageId);
  });

  // --------------------------------------------------------------------------
  // 404
  // --------------------------------------------------------------------------

  app.all(route("/*"), (c) => handleHttpAction(engine, c, prefix));
  // hono 的 `/*` 不匹配前缀自身（`/convex`），补一条让 404 形状保持一致。
  if (prefix) app.all(prefix, (c) => handleHttpAction(engine, c, prefix));

  return async (
    request: Request,
    context: HttpRequestContext = {},
  ): Promise<Response> => {
    if (request.method === "OPTIONS") {
      // Private Network Access：HTTPS 页面（托管 dashboard）访问 http://localhost
      // 时浏览器会先发 PNA 预检，预检响应必须带这个头，否则请求被拒绝。
      return new Response(null, {
        status: 204,
        headers: {
          ...CORS_HEADERS,
          ...(context.local === true
            ? { "access-control-allow-private-network": "true" }
            : {}),
        },
      });
    }
    const response = await app.request(request, undefined, {
      local: context.local === true,
    });
    // 用户 httpAction 可能直接返回 fetch() / Response.redirect() 的响应，
    // 这类 Response 的 headers 是 immutable，直接 set 会抛 TypeError。
    // 复制一份再写 CORS 头；204/205/304 不允许带 body。
    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(CORS_HEADERS)) {
      headers.set(name, value);
    }
    if (
      context.local === true &&
      request.headers.get("access-control-request-private-network") === "true"
    ) {
      headers.set("access-control-allow-private-network", "true");
    }
    const nullBody =
      response.status === 204 ||
      response.status === 205 ||
      response.status === 304;
    return new Response(nullBody ? null : response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };
}

/** 判断请求是否有 dashboard / system 权限。 */
export function isSystemRequest(
  engine: Engine,
  request: Request,
  context: HttpRequestContext = {},
): boolean {
  const header = request.headers.get("authorization")?.trim() ?? "";
  if (engine.adminToken) {
    return (
      header.toLowerCase().startsWith("convex ") &&
      header.slice("convex ".length).trim() === engine.adminToken
    );
  }
  return context.local === true;
}

/** 设置接口鉴权：兼容 dashboard 的 Convex / Bearer 两种写法。 */
export function isSettingsRequest(
  engine: Engine,
  request: Request,
  context: HttpRequestContext = {},
): boolean {
  const header = request.headers.get("authorization")?.trim() ?? "";
  const key = header.toLowerCase().startsWith("convex ")
    ? header.slice("convex ".length).trim()
    : header.toLowerCase().startsWith("bearer ")
      ? header.slice("bearer ".length).trim()
      : "";
  const headerKey = request.headers.get("x-flat-admin-key")?.trim() ?? "";
  if (engine.adminToken) {
    return key === engine.adminToken || headerKey === engine.adminToken;
  }
  return context.local === true;
}

// ----------------------------------------------------------------------------
// 函数执行
// ----------------------------------------------------------------------------

async function handleFunctionCall(
  engine: Engine,
  c: AppContext,
  operation: "query" | "mutation" | "action" | "function",
  systemAuthorized: boolean,
): Promise<Response> {
  let body: ApiRequestBody;
  try {
    body = await parseBody(c);
  } catch (error) {
    return json({ status: "error", errorMessage: messageOf(error) }, 400);
  }
  const path = body.path;
  if (typeof path !== "string" || path.length === 0) {
    return json(
      { status: "error", errorMessage: "Request body is missing `path`" },
      400,
    );
  }
  if ((path.startsWith("_system/") || body.componentPath) && !systemAuthorized)
    return forbidden();
  // 用户 Bearer JWT 与 Convex 管理令牌分开处理，已配置 Auth 时拒绝无效的用户凭据。
  const bearer = /^Bearer\s+(\S+)$/i.exec(
    c.req.header("Authorization")?.trim() ?? "",
  );
  const identity =
    bearer && engine.convexAuth
      ? await engine.convexAuth.verify(bearer[1]!)
      : undefined;
  if (identity === null)
    return json(
      { status: "error", errorMessage: "Invalid authentication token" },
      401,
    );
  const runOptions = {
    allowInternal: systemAuthorized && path.startsWith("_system/"),
    identity,
    ...(typeof body.componentPath === "string" && body.componentPath
      ? { componentPath: body.componentPath }
      : {}),
  };

  let args: Record<string, unknown>;
  try {
    args = decodeArgs(body.args, operation === "function");
  } catch (error) {
    return json({ status: "error", errorMessage: messageOf(error) }, 400);
  }

  try {
    if (operation === "query") {
      const value = await engine.runQuery(path, args, runOptions);
      return json({
        status: "success",
        value: convexToJson(value ?? null),
        logLines: [],
      });
    }
    if (operation === "mutation") {
      const { value, version } = await engine.runMutation(
        path,
        args,
        runOptions,
      );
      return json({
        status: "success",
        // mutation 没有返回值时官方会编码成 null；convexToJson(undefined) 会抛错。
        value: convexToJson(value ?? null),
        version,
        logLines: [],
      });
    }
    if (operation === "action") {
      const value = await engine.runAction(path, args, runOptions);
      return json({
        status: "success",
        value: convexToJson(value ?? null),
        logLines: [],
      });
    }
    // /api/function：按注册表分发（组件函数需要带 componentPath）。
    const entry = engine.getFunction(path, runOptions.componentPath);
    if (!entry) throw new Error(`Function "${path}" is not registered`);
    if (entry.definition.internal && !runOptions.allowInternal) {
      throw new Error(
        `Function "${path}" is internal and cannot be called by clients`,
      );
    }
    const value =
      entry.definition.kind === "query"
        ? await engine.runQuery(path, args, runOptions)
        : entry.definition.kind === "mutation"
          ? (await engine.runMutation(path, args, runOptions)).value
          : await engine.runAction(path, args, runOptions);
    return json({
      status: "success",
      value: convexToJson(value ?? null),
      logLines: [],
    });
  } catch (error) {
    return udfError(error);
  }
}

/**
 * 分发 `convex/http.ts` 里声明的 HTTP action。
 *
 * 路径处理：
 * - 先去掉 flat 的 API 前缀（`/convex`）；
 * - `/_http/foo` 在 Engine 里会被还原成 `/foo`（与 Convex site URL 一致）；
 * - 没有命中任何路由时返回 JSON 404，而不是 HTML。
 */
async function handleHttpAction(
  engine: Engine,
  c: AppContext,
  prefix: string,
): Promise<Response> {
  const url = new URL(c.req.url);
  let pathname = url.pathname;
  if (prefix && (pathname === prefix || pathname.startsWith(`${prefix}/`))) {
    pathname = pathname.slice(prefix.length) || "/";
  }
  const match = engine.lookupHttpAction(pathname, c.req.method);
  if (!match) return notFound(`No HTTP action routed for ${pathname}`);
  try {
    return await engine.runHttpAction(match, c.req.raw);
  } catch (error) {
    return json(
      { status: "error", errorMessage: messageOf(error), logLines: [] },
      500,
    );
  }
}

/** dashboard 的 Custom Query：只允许运行已注册的函数。 */
async function handleRunTestFunction(
  engine: Engine,
  c: AppContext,
): Promise<Response> {
  let body: Record<string, any>;
  try {
    body = (await parseBody(c)) as Record<string, any>;
  } catch (error) {
    return json({ status: "error", errorMessage: messageOf(error) }, 400);
  }
  const providedKey = typeof body.adminKey === "string" ? body.adminKey : "";
  const authorized = engine.adminToken
    ? providedKey === engine.adminToken
    : c.env.local === true;
  if (!authorized) {
    return json(
      { status: "error", errorMessage: "Permission denied.", logLines: [] },
      403,
    );
  }
  const path =
    typeof body.path === "string"
      ? body.path
      : typeof body.functionPath === "string"
        ? body.functionPath
        : "";
  if (!path) {
    return json(
      {
        status: "error",
        errorMessage:
          "Custom Query source execution is disabled. Pass { path, args } to run an existing query.",
        errorData: null,
        logLines: [],
      },
      400,
    );
  }
  try {
    const args = (body.args ?? {}) as Record<string, unknown>;
    const componentPath =
      typeof body.componentPath === "string" ? body.componentPath : undefined;
    const entry = engine.getFunction(path, componentPath);
    if (!entry) throw new Error(`Function "${path}" is not registered`);
    const value =
      entry.definition.kind === "query"
        ? await engine.runQuery(path, args, { allowInternal: true })
        : entry.definition.kind === "mutation"
          ? (await engine.runMutation(path, args, { allowInternal: true }))
              .value
          : await engine.runAction(path, args, { allowInternal: true });
    return json({
      status: "success",
      value: convexToJson(value ?? null),
      logLines: [],
    });
  } catch (error) {
    return json({
      status: "error",
      errorMessage: messageOf(error),
      errorData: null,
      logLines: [],
    });
  }
}

// ----------------------------------------------------------------------------
// dashboard 数据
// ----------------------------------------------------------------------------

function handleJsonSchemas(engine: Engine, rawUrl: string): Response {
  const url = new URL(rawUrl);
  const schema = schemaJson(engine.schema) as {
    tables: Array<{ tableName: string; documentType: unknown }>;
  };
  const byName: Record<string, unknown> = {};
  for (const table of schema.tables)
    byName[table.tableName] = table.documentType;
  if (url.searchParams.get("byComponent") !== "true") return json(byName);
  return json({ "": byName });
}

function handleAppMetrics(
  engine: Engine,
  rawUrl: string,
  prefix = "",
): Response {
  const url = new URL(rawUrl);
  // `metric` 必须从「去掉 API 前缀」后的路径里取；否则 `prefix: "/convex"`
  // 时 pathname 是 `/convex/api/app_metrics/udf_rate`，会落到 default 分支返回
  // `[]`，dashboard 的 Health / Logs 页面因此没有数据或直接报错。
  let pathname = url.pathname;
  if (prefix && (pathname === prefix || pathname.startsWith(`${prefix}/`))) {
    pathname = pathname.slice(prefix.length) || "/";
  }
  const window = parseMetricsWindow(url);
  const logs = engine.metricsLogs();
  const udfPath = url.searchParams.get("path") ?? undefined;
  const rawType = url.searchParams.get("udfType");
  const udfType =
    rawType === "Query" ||
    rawType === "Mutation" ||
    rawType === "Action" ||
    rawType === "HttpAction"
      ? rawType
      : undefined;
  const selected = selectMetricsLogs(logs, {
    ...(udfPath ? { path: udfPath } : {}),
    ...(udfType ? { udfType } : {}),
  });

  const metric = pathname.slice("/api/app_metrics/".length);
  switch (metric) {
    case "stream_function_logs": {
      const cursor = Number(url.searchParams.get("cursor") ?? 0);
      const entries = engine
        .metricsLogs()
        .filter((entry) => entry.at > (Number.isFinite(cursor) ? cursor : 0))
        .sort((a, b) => a.at - b.at)
        .map((entry) => {
          const meta = entry.meta;
          const resources = entry.resources;
          return {
            kind: "Completion",
            componentPath: undefined,
            identifier: entry.path,
            udfType: udfTypeOf(entry.kind),
            arguments: [],
            logLines: [],
            timestamp: Math.floor(entry.at / 1000),
            success: entry.status === "success" ? null : false,
            error: entry.error ?? null,
            cachedResult: false,
            executionTime: entry.durationMs / 1000,
            requestId: meta?.requestId ?? `log_${entry.at}`,
            executionId: meta?.executionId ?? `log_${entry.at}`,
            returnBytes: resources?.returnBytes ?? 0,
            caller: meta?.caller ?? "client",
            environment: "isolate",
            identityType: meta?.identityType ?? "anonymous",
            usageStats: resources
              ? {
                  memoryMb: resources.memoryMb,
                  cpuTimeMs: resources.cpuTimeMs,
                  dbRowsRead: resources.dbRowsRead,
                  dbRowsWritten: resources.dbRowsWritten,
                  dbBytesRead: resources.dbBytesRead,
                  dbBytesWritten: resources.dbBytesWritten,
                  fileBytesRead: resources.fileBytesRead,
                  fileBytesWritten: resources.fileBytesWritten,
                  textSearchBytesQueried: resources.textSearchBytesQueried,
                  textSearchBytesWritten: resources.textSearchBytesWritten,
                  vectorSearchBytesQueried: resources.vectorSearchBytesQueried,
                  vectorSearchBytesWritten: resources.vectorSearchBytesWritten,
                  returnBytes: resources.returnBytes,
                }
              : {},
            parentExecutionId: meta?.parentExecutionId ?? null,
            executionTimestamp: Math.floor(entry.at / 1000),
          };
        });
      return json({ entries, newCursor: Date.now() });
    }
    case "udf_rate":
      return json(
        udfRate(
          window,
          selected,
          url.searchParams.get("metric") ?? "invocations",
        ),
      );
    case "cache_hit_percentage":
      return json(cacheHitPercentage(window, selected));
    case "latency_percentiles":
      return json(
        latencyPercentiles(
          window,
          selected,
          readPercentiles(url.searchParams.get("percentiles")),
        ),
      );
    case "function_call_count_top_k": {
      const k = Number(url.searchParams.get("k") ?? 5);
      return json(
        functionCallCountTopK(window, selected, Number.isFinite(k) ? k : 5),
      );
    }
    case "subscription_invalidations_top_k":
      return json([]);
    case "scheduled_job_lag":
      return json(scheduledJobLag(window));
    case "function_concurrency":
      return json(functionConcurrency(window));
    default:
      return json([]);
  }
}

/** dashboard 的设置类路径（去掉 `/api/v1` 前缀后比较）。 */
function isSettingsPath(path: string): boolean {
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

async function handleSettings(
  path: string,
  engine: Engine,
  c: AppContext,
): Promise<Response> {
  if (path === "/list_usage_limits") {
    return json({ usageLimits: engine.listUsageLimits() });
  }
  if (path === "/create_usage_limit") {
    return json(engine.createUsageLimit(await readSettingsBody(c)));
  }
  if (path.startsWith("/update_usage_limit/")) {
    const id = decodeURIComponent(path.slice("/update_usage_limit/".length));
    const updated = engine.updateUsageLimit(id, await readSettingsBody(c));
    return updated ? json(updated) : notFound(`Usage limit "${id}" not found`);
  }
  if (path.startsWith("/delete_usage_limit/")) {
    const id = decodeURIComponent(path.slice("/delete_usage_limit/".length));
    engine.deleteUsageLimit(id);
    return json({ ok: true });
  }
  if (path === "/get_current_usage") {
    return json({ metrics: currentUsage(engine), seedStatus: "complete" });
  }
  if (path === "/data/list_active_syncs") return json({ syncs: [] });
  if (path.startsWith("/data/")) return json({});
  return json({ ok: true });
}

/** 读取设置类 POST 的 JSON body；空 / 非法时按空对象处理。 */
async function readSettingsBody(
  c: AppContext,
): Promise<Record<string, unknown>> {
  try {
    const body = await c.req.json();
    return body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** dashboard Usage Limits 表里的指标 key。 */
const USAGE_METRIC_KEYS = [
  "functionCalls",
  "queryMutationComputeGbHours",
  "actionComputeConvexGbHours",
  "actionComputeNodeJsGbHours",
  "actionComputeCpuGbHours",
  "databaseIoGb",
  "searchQueryGb",
  "dataEgressGb",
  "aiGatewayCostDollars",
] as const;

/**
 * `/get_current_usage` 的形状。
 *
 * dashboard 读的是 `metrics[metric].usage.current_day / current_month`；
 * 之前直接返回数字，会让 Usage Limits 页面在 `?.usage[...]` 上崩掉。
 * flat 只统计函数调用次数，其它指标先给 0。
 */
function currentUsage(
  engine: Engine,
): Record<string, { usage: { current_day: number; current_month: number } }> {
  const now = new Date();
  const dayStart = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const logs = engine.metricsLogs();
  const callsToday = logs.filter((log) => log.at >= dayStart).length;
  const callsThisMonth = logs.filter((log) => log.at >= monthStart).length;
  return Object.fromEntries(
    USAGE_METRIC_KEYS.map((key) => [
      key,
      {
        usage: {
          current_day: key === "functionCalls" ? callsToday : 0,
          current_month: key === "functionCalls" ? callsThisMonth : 0,
        },
      },
    ]),
  );
}

/** `/api/usage`：dashboard 的用量总览（来自内存里的执行指标）。 */
function usageSummary(engine: Engine): {
  ok: true;
  totals: Record<string, number>;
  functions: Array<{
    path: string;
    component: null;
    invocations: number;
    errors: number;
    totalDurationMs: number;
    averageDurationMs: number;
    logLines: number;
  }>;
} {
  const logs = engine.metricsLogs();
  const byPath = new Map<
    string,
    { invocations: number; errors: number; totalDurationMs: number }
  >();
  for (const log of logs) {
    const entry = byPath.get(log.path) ?? {
      invocations: 0,
      errors: 0,
      totalDurationMs: 0,
    };
    entry.invocations += 1;
    if (log.status === "error") entry.errors += 1;
    entry.totalDurationMs += log.durationMs;
    byPath.set(log.path, entry);
  }
  const totalDurationMs = logs.reduce((sum, log) => sum + log.durationMs, 0);
  return {
    ok: true,
    totals: {
      ...(engine.databaseStorageBytes === undefined
        ? {}
        : { databaseStorageBytes: engine.databaseStorageBytes }),
      invocations: logs.length,
      errors: logs.filter((log) => log.status === "error").length,
      totalDurationMs,
      averageDurationMs: logs.length > 0 ? totalDurationMs / logs.length : 0,
      logLines: 0,
      databaseReadDocuments: 0,
      databaseWriteDocuments: 0,
      databaseReadBytes: 0,
      databaseWriteBytes: 0,
      networkEgressBytes: 0,
    },
    functions: [...byPath.entries()]
      .sort((left, right) => right[1].invocations - left[1].invocations)
      .map(([path, entry]) => ({
        path,
        component: null,
        invocations: entry.invocations,
        errors: entry.errors,
        totalDurationMs: entry.totalDurationMs,
        averageDurationMs:
          entry.invocations > 0 ? entry.totalDurationMs / entry.invocations : 0,
        logLines: 0,
      })),
  };
}

// ----------------------------------------------------------------------------
// 文件
// ----------------------------------------------------------------------------

/** 单个上传的最大字节数；与托管 Storage Gateway 的默认对象上限一致。 */
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/** 流式读取请求体，超过上限立即停止，避免先把整个大文件读进内存。 */
async function readUploadBody(
  request: Request,
  max: number,
): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) return null;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function handleUpload(engine: Engine, c: AppContext): Promise<Response> {
  if (c.req.method !== "POST" && c.req.method !== "PUT") {
    return json({ status: "error", errorMessage: "Method not allowed" }, 405);
  }
  const token = new URL(c.req.url).searchParams.get("token") ?? "";
  if (!(await engine.storage.consumeUploadToken(token))) {
    return json(
      { status: "error", errorMessage: "Invalid or expired upload token" },
      403,
    );
  }
  const bytes = await readUploadBody(c.req.raw, MAX_UPLOAD_BYTES);
  if (!bytes) {
    return json(
      { status: "error", errorMessage: "File exceeds the upload size limit" },
      413,
    );
  }
  const contentType = c.req.header("content-type") ?? undefined;
  const storageId = await engine.storage.store(bytes, {
    ...(contentType ? { contentType } : {}),
  });
  return json({ storageId });
}

async function handleDownload(
  engine: Engine,
  storageId: string,
): Promise<Response> {
  const metadata = await engine.storage.getMetadata(storageId);
  const bytes = await engine.storage.readBytes(storageId);
  if (!metadata || !bytes) {
    return json({ status: "error", errorMessage: "File not found" }, 404);
  }
  const buffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  return new Response(buffer, {
    status: 200,
    headers: {
      "content-type": metadata.contentType ?? "application/octet-stream",
      "content-length": String(bytes.byteLength),
      "cache-control": "public, max-age=31536000, immutable",
    },
  });
}

// ----------------------------------------------------------------------------
// 工具
// ----------------------------------------------------------------------------

async function parseBody(c: AppContext): Promise<ApiRequestBody> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new Error("Request body must be valid JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Request body must be a JSON object");
  }
  return raw as ApiRequestBody;
}

/**
 * 解码函数参数：官方客户端把参数包在数组里
 * （`args: [convexToJson(args)]`），`/api/function` 直接传对象。
 */
function decodeArgs(args: unknown, asObject = false): Record<string, unknown> {
  const value = asObject ? args : Array.isArray(args) ? args[0] : args;
  if (value === undefined || value === null) return {};
  const decoded = jsonToConvex(value);
  if (
    typeof decoded !== "object" ||
    decoded === null ||
    Array.isArray(decoded)
  ) {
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
      ...(serialized.errorData !== undefined
        ? { errorData: serialized.errorData }
        : {}),
      logLines: [],
    },
    UDF_ERROR_STATUS,
  );
}

function json(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return Response.json(body, {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

function forbidden(): Response {
  return json({ status: "error", errorMessage: "Permission denied" }, 403);
}

function notFound(message: string): Response {
  return json({ status: "error", errorMessage: message }, 404);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
