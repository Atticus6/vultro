import { DashboardService, type DashboardOptions } from "./dashboard.ts";
import type { Runtime } from "./runtime.ts";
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
}

export interface HttpApiOptions {
  /** 直接注入 DashboardService（高级用法）。 */
  dashboard?: DashboardService;
  /** 或者只传 dashboard 配置，由这里创建。 */
  dashboardOptions?: DashboardOptions;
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

    try {
      switch (url.pathname) {
        case "/api/query":
        case "/api/query_at_ts":
          return await handleQuery(request, runtime);
        case "/api/mutation":
          return await handleMutation(request, runtime, { public: true });
        case "/api/action":
          return await handleAction(request, runtime, { public: true });
        case "/api/function":
          return await handleFunction(request, runtime);
        case "/api/query_ts":
          return json({ ts: encodeU64(runtime.version) });
        case "/internal/query":
          return await handleQuery(request, runtime);
        case "/internal/mutation":
          return await handleMutation(request, runtime, { public: false });
        case "/internal/action":
          return await handleAction(request, runtime, { public: false });
        case "/internal/query-batch":
          return await handleQueryBatch(request, runtime);
        case "/internal/version":
          return json({ version: runtime.version, ts: encodeU64(runtime.version) });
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

async function handleQuery(request: Request, runtime: Runtime): Promise<Response> {
  const body = await parseBody(request);
  const path = requirePath(body);
  const args = decodeArgs(body.args);
  try {
    const { result, logLines } = await runtime.runPublicQuery(path, args);
    return json({ status: "success", value: convexToJson(result), logLines });
  } catch (error) {
    return udfError(error);
  }
}

async function handleMutation(
  request: Request,
  runtime: Runtime,
  options: { public: boolean },
): Promise<Response> {
  const body = await parseBody(request);
  const path = requirePath(body);
  const args = decodeArgs(body.args);
  // SyncDO 自己会广播 transition，因此内部 mutation 可以要求不重复通知。
  const notify = request.headers.get("x-vultro-notify") !== "false";
  try {
    const { result, version, logLines } = options.public
      ? await runtime.runPublicMutation(path, args, { notify })
      : await runtime.runMutation(path, args, { notify });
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
  options: { public: boolean },
): Promise<Response> {
  const body = await parseBody(request);
  const path = requirePath(body);
  const args = decodeArgs(body.args);
  try {
    const { result, logLines } = options.public
      ? await runtime.runPublicAction(path, args)
      : await runtime.runAction(path, args);
    return json({ status: "success", value: convexToJson(result), logLines });
  } catch (error) {
    return udfError(error);
  }
}

/** `/api/function` 的 args 是单个编码对象，而不是数组。 */
async function handleFunction(request: Request, runtime: Runtime): Promise<Response> {
  const body = await parseBody(request);
  const path = requirePath(body);
  const args = decodeArgs(body.args, true);
  try {
    const fn = runtime.registry.require(path);
    const result =
      fn.kind === "query"
        ? await runtime.runPublicQuery(path, args)
        : fn.kind === "mutation"
          ? await runtime.runPublicMutation(path, args)
          : await runtime.runPublicAction(path, args);
    return json({ status: "success", value: convexToJson(result.result), logLines: [] });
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
    queries?: Array<{ id: number; path: string; args?: unknown }>;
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
  }> = [];

  queries.forEach((query, index) => {
    try {
      pending.push({
        index,
        id: query.id,
        path: query.path,
        args: decodeArgs(query.args),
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
  const batch = await runtime.runQueryBatch(
    pending.map((query) => ({
      path: query.path,
      args: query.args,
      publicOnly: true,
    })),
  );

  batch.forEach((result, batchIndex) => {
    const query = pending[batchIndex]!;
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
