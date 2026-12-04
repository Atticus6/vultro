import { Hono } from "hono";
import type { Context } from "hono";
import { cors } from "hono/cors";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Runtime } from "./runtime.ts";
import type { Doc } from "./database.ts";
import { shapesJson, validatorJson } from "./system.ts";
import {
  cacheHitPercentage,
  functionCallCountTopK,
  latencyPercentiles,
  parseMetricsWindow,
  selectMetricsLogs,
  udfRate,
  type MetricsFilter,
  type UdfType,
} from "./app-metrics.ts";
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

/**
 * Convex 的 UDF 错误使用非标准状态码 560。
 *
 * Hono 的 `ContentfulStatusCode` 只覆盖标准状态码，而 `c.json(body, status)`
 * 的类型要求落在该联合里。Convex 协议要求 560，因此这里做一次断言；
 * 运行时 Hono 会原样写出该状态码。
 */
const UDF_ERROR_STATUS = 560 as ContentfulStatusCode;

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
  /**
   * 系统 UDF 的 admin token。设置后 `Authorization: Convex <token>` 才能
   * 调用 `_system/frontend/*` 系统 UDF。
   *
   * 未设置时**不会**退化成「localhost 免 token」：请求的 hostname 来自
   * 客户端可伪造的 Host 头，用它判断来源是安全漏洞（实测外部地址发
   * `Host: localhost` 就能拿到 `/api/json_schemas` 数据）。要放开本机访问，
   * 由平台层在调用时通过 `HttpRequestContext.local` 显式声明。
   */
  adminToken?: string;
}

/**
 * 单次请求的平台上下文。
 *
 * 由适配层（`@vultro/runtime-cf` / `@vultro/runtime-bun`）填写，内核不自己推断。
 */
export interface HttpRequestContext {
  /**
   * 这次请求是否来自本机（受信）。
   *
   * **必须**基于真实连接来源判定，例如 Bun 的 `server.requestIP()`；
   * 不能从 hostname / Host 头推导。拿不准时省略（按不受信处理）。
   *
   * `local: true` 的请求直接放行系统接口——本地开发不再需要
   * `VULTRO_ADMIN_TOKEN`。Cloudflare dev 由 vite 插件向 dev 配置注入
   * `VULTRO_TRUST_LOCALHOST=true`（生产构建不含它，远端请求仍需凭据）。
   */
  local?: boolean;
}

export interface HttpApi {
  (request: Request, context?: HttpRequestContext): Promise<Response>;
}

export function createHttpApi(runtime: Runtime, options: HttpApiOptions = {}): HttpApi {
  // 公开 API 中间件把验签后的身份挂在 context 上，供各 handler 读取。
  //
  // `Bindings.local` 由 `handle()` 每次调用时从平台上下文注入——Hono 的
  // `app.fetch(request, env)` 第二个参数就是 Bindings，这样不需要全局变量，
  // 并发请求之间也不会互相污染。
  const app = new Hono<{
    Variables: { identity?: unknown; local?: boolean };
    Bindings: { local?: boolean };
  }>();

  // 把本次请求的「是否来自本机」搬进 Variables，供各 handler 统一读取。
  app.use("*", async (c, next) => {
    c.set("local", c.env?.local === true);
    await next();
  });

  // CORS：使用 Hono 官方中间件统一处理预检与实际响应头。
  //
  // 内核 API（/api/*、/internal/*、/_storage/*、/health、平台设置接口）对任意
  // 来源开放，与官方 Convex HTTP API 行为一致。
  const corsMiddleware = cors({
    origin: "*",
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: ["authorization", "content-type", "convex-client"],
    exposeHeaders: ["content-type"],
  });
  app.use("*", corsMiddleware);

  // deployment 的公开签名公钥。Convex Auth / 自建 JWT 客户端通过它验证
  // `ctx.auth.signJwt()` 签发的 access token。路由会随 API 前缀一起挂载，
  // 因此地址是 `<cloudUrl>/.well-known/jwks.json`。
  app.get("/.well-known/jwks.json", async (c) => {
    const jwks = await runtime.deploymentJwks();
    return c.json(jwks, 200, {
      "cache-control": "public, max-age=300",
    });
  });
  // 官方 dashboard 的 Deployment Settings / Integrations 平台 API。
  //
  // 这些接口既可能挂在 deployment 根路径（/create_usage_limit），也可能带
  // `/api/v1` 前缀。用一个前缀无关的注册 helper，把鉴权中间件和 handler
  // 都注册两次，避免子应用挂到 `/` 时它的 `use("*")` 变成全局中间件。
  const requireSettings = async (c: Context, next: () => Promise<void>) => {
    if (!isSettingsRequest(c.req.raw, options.adminToken, c.get("local") === true)) {
      return c.json({ message: "Permission denied" }, 403);
    }
    await next();
  };
  const registerSettings = (path: string): void => {
    for (const prefix of ["", "/api/v1"]) {
      const full = `${prefix}${path}`;
      app.use(full, requireSettings);
      app.all(full, (c) => handleSettingsApi(c, runtime));
    }
  };
  registerSettings("/pause_deployment");
  registerSettings("/unpause_deployment");
  registerSettings("/list_usage_limits");
  registerSettings("/get_current_usage");
  registerSettings("/create_usage_limit");
  registerSettings("/update_usage_limit/:id");
  registerSettings("/delete_usage_limit/:id");
  registerSettings("/create_log_stream");
  registerSettings("/update_log_stream/:id");
  registerSettings("/delete_log_stream/:id");
  registerSettings("/data/*");

  // 系统接口统一鉴权：`Authorization: Convex <admin key>` 或 localhost。
  //
  // dashboard 的 schema / shapes / usage / app_metrics 都依赖它。封装成
  // Hono 中间件而不是包裹每个 handler，好处是：
  // - 鉴权与业务处理解耦，handler 只关心自己的逻辑；
  // - 未授权时在进入 handler 前就返回 403，不会浪费解析请求体的开销；
  // - 新增系统接口只要在对应路径上 `app.use(...)` 即可，不会漏鉴权。
  const requireSystem = async (c: Context, next: () => Promise<void>) => {
    if (!isSystemRequest(c.req.raw, options.adminToken, c.get("local") === true)) {
      return c.json({ message: "Permission denied" }, 403);
    }
    await next();
  };
  app.use("/api/json_schemas", requireSystem);
  app.use("/api/shapes2", requireSystem);
  app.use("/api/usage", requireSystem);
  // `/api/app_metrics/*` 同时覆盖基路径与所有子路径，与之前 startsWith 等价。
  app.use("/api/app_metrics/*", requireSystem);

  // 官方 dashboard 的 json_schemas：Settings / S3 导出用它列出表。
  app.get("/api/json_schemas", (c) => {
    const byComponent = c.req.query("byComponent") === "true";
    const schemasFor = (target: Runtime): Record<string, unknown> =>
      Object.fromEntries(
        [...target.schema.tables.values()].map((table) => [
          table.name,
          validatorJson(table.validator),
        ]),
      );
    if (!byComponent) return c.json(schemasFor(runtime));
    const result: Record<string, unknown> = { "": schemasFor(runtime) };
    const walk = (owner: Runtime, prefix: string): void => {
      for (const [name, component] of owner.components) {
        const path = prefix ? `${prefix}.${name}` : name;
        result[path] = schemasFor(component);
        walk(component, path);
      }
    };
    walk(runtime, "");
    return c.json(result);
  });

  // 官方 dashboard 的 shapes2：Data / Schema 页用它生成建议 schema。
  app.get("/api/shapes2", (c) => {
    const componentName = c.req.query("component") ?? "";
    const target = componentName ? runtime.components.get(componentName) : runtime;
    return c.json(target ? shapesJson(target) : {});
  });

  // 函数调用 / 日志 usage 汇总，Dashboard 与运维脚本共用。
  app.get("/api/usage", (c) => c.json({ ok: true, ...runtime.usageStats(500) }));

  // 官方 dashboard 的 app metrics / 日志流接口。
  //
  // 每个已知指标都必须返回 dashboard 期望的**具体形状**，不能一律给 `[]`：
  // 前端解析 `latency_percentiles` 时是 `n.get([...n.keys()][0]).entries()`，
  // 空 Map 会让 `s[0]` 变成 undefined 并抛
  // `TypeError: Cannot read properties of undefined (reading 'entries')`。
  // 具体协议见 `app-metrics.ts` 的文件头注释。
  app.all("/api/app_metrics/stream_function_logs", (c) =>
    handleAppMetricsLogs(c, runtime),
  );
  app.all("/api/app_metrics/udf_rate", (c) => handleAppMetricsUdfRate(c, runtime));
  app.all("/api/app_metrics/cache_hit_percentage", (c) =>
    handleAppMetricsCacheHit(c, runtime),
  );
  app.all("/api/app_metrics/latency_percentiles", (c) =>
    handleAppMetricsLatency(c, runtime),
  );
  app.all("/api/app_metrics/function_call_count_top_k", (c) =>
    handleAppMetricsTopK(c, runtime),
  );
  app.all("/api/app_metrics/subscription_invalidations_top_k", (c) =>
    handleAppMetricsSubscriptionInvalidations(c),
  );
  app.all("/api/app_metrics/scheduled_job_lag", (c) =>
    c.json(emptyTimeseries(new URL(c.req.url))),
  );
  app.all("/api/app_metrics/function_concurrency", (c) => {
    const { start, end, count } = parseMetricWindow(new URL(c.req.url));
    return c.json(runtime.getConcurrencyTimeseries(start, end, count));
  });
  // 兜底仍然返回 `[]`：dashboard 还有未枚举的指标，空数组是它唯一能安全
  // 处理的形状（这些图表都做了长度判断）。已枚举的接口在上面单独注册。
  app.all("/api/app_metrics/*", (c) => c.json([]));

  // 文件存储：上传地址由 ctx.storage.generateUploadUrl() 生成，
  // 下载地址由 ctx.storage.getUrl() 返回。两者都直接访问 DO。
  app.all("/_storage/upload", (c) =>
    runtime.handleStorageUpload(c.req.raw, c.req.query("token") ?? ""),
  );
  app.all("/_storage/file/:storageId", (c) =>
    runtime.handleStorageDownload(
      // Hono 已经对路径参数做过 URL 解码，这里不能再解一次，
      // 否则 `%252F` 这类双重编码的 ID 会被错误还原。
      c.req.param("storageId"),
      c.req.query("component") ?? undefined,
    ),
  );

  // 公开 HTTP API 统一解析 Bearer token；无效 token 直接 401，
  // 不会带着匿名身份继续执行函数。
  //
  // 用中间件而不是在每个 handler 里重复解析：只有公开 API 需要 JWT，
  // `/internal/*` 与 dashboard 平台接口都走各自的鉴权。
  const publicApiPaths = new Set([
    "/api/query",
    "/api/query_at_ts",
    "/api/mutation",
    "/api/action",
    "/api/function",
  ]);
  app.use("*", async (c, next) => {
    if (!publicApiPaths.has(c.req.path)) return await next();
    const auth = await authenticateRequest(c, runtime);
    if (auth.unauthorized) {
      return c.json(
        { status: "error", errorMessage: "Invalid authentication token", logLines: [] },
        401,
      );
    }
    c.set("identity", auth.identity);
    await next();
  });

  const identityOf = (c: Context): unknown => c.get("identity");
  const allowSystemOf = (c: Context): boolean =>
    isSystemRequest(c.req.raw, options.adminToken, c.get("local") === true);

  // 官方 dashboard / CLI 的 Custom Query 入口。请求体里的 adminKey
  // 由本地或配置的管理 token 校验。与 Concave 一致，这里只执行已经
  // codegen / 构建好的 query，不接受任意 JavaScript 源码。
  app.post("/api/run_test_function", async (c) => {
    const body = (await parseBody(c.req.raw)) as {
      adminKey?: unknown;
      path?: unknown;
      functionPath?: unknown;
      bundle?: { source?: unknown; path?: unknown };
      args?: unknown;
      componentId?: unknown;
    };
    const providedKey = typeof body.adminKey === "string" ? body.adminKey : "";
    const local = c.get("local") === true;
    if (options.adminToken ? providedKey !== options.adminToken : !local) {
      return c.json(
        { status: "error", errorMessage: "Permission denied.", logLines: [] },
        403,
      );
    }
    const path =
      typeof body.path === "string"
        ? body.path
        : typeof body.functionPath === "string"
          ? body.functionPath
          : typeof body.bundle?.path === "string"
            ? body.bundle.path
            : "";
    const componentId =
      typeof body.componentId === "string" && body.componentId !== ""
        ? body.componentId
        : undefined;
    if (!path) {
      return c.json(
        {
          status: "error",
          errorMessage:
            "Custom Query source execution is disabled. Pass { path, args } " +
            "to run an existing query function.",
          errorData: null,
          logLines: [],
        },
        400,
      );
    }
    try {
      const { result } = await runtime.runMutation(
        "_system/frontend/runCustomQuery:default",
        {
          path,
          args: body.args ?? {},
          ...(componentId ? { componentId } : {}),
        },
        { allowSystem: true },
      );
      const payload = result as { value?: unknown; logLines?: string[] };
      return c.json({
        status: "success",
        value: convexToJson(payload.value ?? null),
        logLines: payload.logLines ?? [],
      });
    } catch (error) {
      return c.json({
        status: "error",
        errorMessage: error instanceof Error ? error.message : String(error),
        errorData: null,
        logLines: [],
      });
    }
  });

  app.all("/api/query", (c) => handleQuery(c, runtime, identityOf(c), allowSystemOf(c)));
  app.all("/api/query_at_ts", (c) =>
    handleQuery(c, runtime, identityOf(c), allowSystemOf(c)),
  );
  app.all("/api/mutation", (c) =>
    handleMutation(c, runtime, {
      public: true,
      identity: identityOf(c),
      allowSystem: allowSystemOf(c),
    }),
  );
  app.all("/api/action", (c) =>
    handleAction(c, runtime, {
      public: true,
      identity: identityOf(c),
      allowSystem: allowSystemOf(c),
    }),
  );
  app.all("/api/function", (c) =>
    handleFunction(c, runtime, identityOf(c), allowSystemOf(c)),
  );
  app.all("/api/query_ts", (c) => c.json({ ts: encodeU64(runtime.version) }));
  // Convex 自托管 dashboard 在登录时先探测这个接口。
  // 返回空的 allowedOps 表示「可以连接，但没有细粒度操作白名单」；
  // 真正的写权限仍然由 dashboard 自己的 admin token / read-only 控制。
  app.all("/api/check_admin_key", (c) => c.json({ allowedOps: [], isReadOnly: false }));

  // SyncDO 内部路由：不经过公开/内部函数检查，因为 SyncDO 代表已经
  // 建立连接的客户端；外部 HTTP 无法访问 /internal/*（Worker 不转发）。
  app.all("/internal/query", (c) => handleQuery(c, runtime));
  app.all("/internal/mutation", (c) => handleMutation(c, runtime, { public: false }));
  app.all("/internal/action", (c) => handleAction(c, runtime, { public: false }));
  // SyncDO 代表已经建立连接的客户端：仍然强制 public，但允许携带
  // 经过 JWT 验签后的 identity（外部 HTTP 无法访问 /internal/*）。
  app.all("/internal/public-mutation", (c) =>
    handleMutation(c, runtime, {
      public: true,
      trustBodyIdentity: true,
      trustBodyAllowSystem: true,
    }),
  );
  app.all("/internal/public-action", (c) =>
    handleAction(c, runtime, {
      public: true,
      trustBodyIdentity: true,
      trustBodyAllowSystem: true,
    }),
  );
  app.all("/internal/authenticate", async (c) => {
    const body = (await parseBody(c.req.raw)) as { token?: unknown };
    const token = typeof body.token === "string" ? body.token : undefined;
    return c.json({
      identity: await runtime.authenticate(token),
      authEnabled: runtime.authEnabled,
    });
  });
  app.all("/internal/query-batch", (c) => handleQueryBatch(c, runtime));
  app.all("/internal/version", (c) =>
    c.json({ version: runtime.version, ts: encodeU64(runtime.version) }),
  );

  // isolated UDF worker 的远程文档存储接口。只允许 Worker 内部 service
  // binding 访问，Worker 默认路由不会暴露 /internal/*。
  app.all("/internal/store/get", async (c) => {
    const body = (await parseBody(c.req.raw)) as { table?: string; id?: string };
    const table = runtime.store.getTable(String(body.table));
    const store = runtime.store as unknown as {
      getAsync?: (table: unknown, id: string) => Promise<Doc | null>;
      get?: (table: unknown, id: string) => Doc | null;
    };
    const doc = store.getAsync
      ? await store.getAsync(table, String(body.id))
      : (store.get?.(table, String(body.id)) ?? null);
    return c.json({ doc });
  });
  app.all("/internal/store/scan", async (c) => {
    const body = (await parseBody(c.req.raw)) as { table?: string };
    const table = runtime.store.getTable(String(body.table));
    const store = runtime.store as unknown as {
      scanAsync?: (table: unknown) => Promise<Doc[]>;
      scan?: (table: unknown) => Doc[];
    };
    const docs = store.scanAsync
      ? await store.scanAsync(table)
      : (store.scan?.(table) ?? []);
    return c.json({ docs });
  });
  app.all("/internal/store/commit", async (c) => {
    const body = (await parseBody(c.req.raw)) as {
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
    return c.json({ version: store.commitTs ?? runtime.version });
  });
  app.all("/internal/store/search", async (c) => {
    const body = (await parseBody(c.req.raw)) as {
      table?: string;
      index?: string;
      tokens?: string[];
      filters?: Array<{ field: string; valueJson: string }>;
    };
    const table = runtime.store.getTable(String(body.table));
    const index = table.searchIndexes?.get(String(body.index));
    if (!index) return c.json({ error: "Search index not found" }, 404);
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
    return c.json({ ids: result ? [...result] : null });
  });
  app.all("/internal/store/vector", async (c) => {
    const body = (await parseBody(c.req.raw)) as { table?: string; index?: string };
    const table = runtime.store.getTable(String(body.table));
    const index = table.vectorIndexes?.get(String(body.index));
    if (!index) return c.json({ error: "Vector index not found" }, 404);
    const store = runtime.store as unknown as {
      vectorEntries?: (
        table: unknown,
        index: unknown,
      ) =>
        | Array<{ docId: string; vector: number[]; bytes: number }>
        | null
        | Promise<Array<{ docId: string; vector: number[]; bytes: number }> | null>;
    };
    const entries = await store.vectorEntries?.(table, index);
    return c.json({ entries: entries ?? null });
  });
  app.all("/internal/store/next-commit", (c) => {
    const store = runtime.store as unknown as { nextCommitTs?: () => number };
    return c.json({ version: store.nextCommitTs?.() ?? runtime.version });
  });

  app.all("/internal/storage/store", async (c) => {
    const body = (await parseBody(c.req.raw)) as {
      data?: string;
      contentType?: string;
    };
    const bytes = Uint8Array.from(atob(String(body.data ?? "")), (char) =>
      char.charCodeAt(0),
    );
    const storageId = await runtime.storage.store(bytes, {
      ...(body.contentType ? { contentType: body.contentType } : {}),
    });
    return c.json({ storageId });
  });
  app.all("/internal/storage/get", async (c) => {
    const body = (await parseBody(c.req.raw)) as { storageId?: string };
    const bytes = await runtime.storage.get(String(body.storageId));
    if (!bytes) return c.json({ data: null });
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return c.json({ data: btoa(binary) });
  });
  app.all("/internal/storage/metadata", async (c) => {
    const body = (await parseBody(c.req.raw)) as { storageId?: string };
    return c.json({
      metadata: runtime.storage.getMetadata(String(body.storageId)),
    });
  });
  app.all("/internal/storage/url", async (c) => {
    const body = (await parseBody(c.req.raw)) as { storageId?: string };
    return c.json({ url: await runtime.storage.getUrl(String(body.storageId)) });
  });
  app.all("/internal/storage/delete", async (c) => {
    const body = (await parseBody(c.req.raw)) as { storageId?: string };
    await runtime.storage.delete(String(body.storageId));
    return c.json({ ok: true });
  });
  app.all("/internal/storage/upload-url", (c) =>
    c.json({ url: runtime.storage.generateUploadUrl() }),
  );

  app.all("/internal/scheduler/run-at", async (c) => {
    const body = (await parseBody(c.req.raw)) as {
      path?: string;
      args?: Record<string, unknown>;
      runAt?: number;
      kind?: "mutation" | "action";
      id?: string;
    };
    const id = await runtime.scheduleRemoteJob(
      String(body.path),
      body.args ?? {},
      Number(body.runAt),
      body.kind,
      body.id,
    );
    return c.json({ id });
  });
  app.all("/internal/scheduler/cancel", async (c) => {
    const body = (await parseBody(c.req.raw)) as { id?: string };
    await runtime.cancelRemoteJob(String(body.id));
    return c.json({ ok: true });
  });

  app.all("/health", (c) =>
    c.json({
      ok: true,
      version: runtime.version,
      functions: runtime.registry.list().map((fn) => ({
        path: fn.path,
        kind: fn.kind,
        public: fn.isPublic,
      })),
    }),
  );

  // convex/http.ts 里声明的自定义 HTTP action。
  //
  // 必须放在内核路由之后、404 之前：Hono 按注册顺序匹配，先注册的内核路由
  // 会优先命中，用户路由只接管剩下的路径（与之前 `reserved` 判断等价）。
  app.all("*", async (c) => {
    const url = new URL(c.req.url);
    const match = runtime.lookupHttpAction(url.pathname, c.req.method);
    if (match) return await runtime.runHttpAction(match, c.req.raw);
    return c.json({ error: `Unknown route: ${url.pathname}` }, 404);
  });

  // 未捕获的框架错误（JSON 解析、参数校验等）返回 400；
  // 用户函数的错误在各自的 handler 里转换成 Convex 错误格式（560）。
  app.onError((error, c) =>
    c.json({ status: "error", errorMessage: errorMessage(error), logLines: [] }, 400),
  );

  return async function handle(
    request: Request,
    context: HttpRequestContext = {},
  ): Promise<Response> {
    // 折叠重复的起始斜杠。
    //
    // 官方 dashboard 用字符串拼接请求地址（`deploymentUrl + "/api/shapes2"`），
    // 用户在登录框里填带尾斜杠的 deployment URL（`http://host:8787/`）时就会
    // 得到 `//api/shapes2`。Hono 按字面匹配，会直接 404；这里在路由前规范化，
    // 让两种写法等价（生产环境不会像 Vite 那样自动 307 重定向）。
    const url = new URL(request.url);
    if (url.pathname.startsWith("//")) {
      url.pathname = url.pathname.replace(/^\/{2,}/, "/");
      request = new Request(url, request);
    }
    // `context.local` 由适配层基于真实连接来源给出（见 `HttpRequestContext`）。
    // 通过 Hono 的 Bindings 传进去，避免用模块级变量造成并发串味。
    return await app.fetch(request, { local: context.local === true });
  };
}

/**
 * 从查询参数里解析 dashboard 的指标筛选条件。
 *
 * - `path` 是函数标识（`todos:list`），对应 `ExecutionLog.path`；
 * - `componentPath` 只在组件函数上出现，缺省表示根组件；
 * - `udfType` 是 `Query` / `Mutation` / `Action` / `HttpAction`。
 */
function readMetricsFilter(url: URL): MetricsFilter {
  const path = url.searchParams.get("path") ?? undefined;
  const componentPath = url.searchParams.get("componentPath") ?? undefined;
  const rawType = url.searchParams.get("udfType");
  const udfType: UdfType | undefined =
    rawType === "Query" ||
    rawType === "Mutation" ||
    rawType === "Action" ||
    rawType === "HttpAction"
      ? rawType
      : undefined;
  return { path, componentPath, udfType };
}

/**
 * `udf_rate`：调用次数（`metric=invocations`）或错误数（`metric=errors`）。
 *
 * dashboard 把返回值当成**每秒速率**，会再乘以桶时长；单位换算在
 * `app-metrics.ts` 的 `udfRate` 里完成。
 */
function handleAppMetricsUdfRate(c: Context, runtime: Runtime): Response {
  const url = new URL(c.req.url);
  const window = parseMetricsWindow(url);
  const logs = selectMetricsLogs(
    runtime.getAllExecutionLogs(5000),
    readMetricsFilter(url),
  );
  return c.json(udfRate(window, logs, url.searchParams.get("metric") ?? ""));
}

/** `cache_hit_percentage`：Vultro 不做查询缓存，命中率恒为 0。 */
function handleAppMetricsCacheHit(c: Context, runtime: Runtime): Response {
  const url = new URL(c.req.url);
  const window = parseMetricsWindow(url);
  const logs = selectMetricsLogs(
    runtime.getAllExecutionLogs(5000),
    readMetricsFilter(url),
  );
  return c.json(cacheHitPercentage(window, logs));
}

/**
 * `latency_percentiles`：执行耗时分位数。
 *
 * 这个接口必须返回非空 Map，否则 dashboard 前端会直接抛
 * `TypeError: Cannot read properties of undefined (reading 'entries')`。
 * 没有请求的 percentile 时退回 dashboard 默认的 P50/P90/P95/P99。
 */
function handleAppMetricsLatency(c: Context, runtime: Runtime): Response {
  const url = new URL(c.req.url);
  const window = parseMetricsWindow(url);
  const percentiles = readPercentiles(url.searchParams.get("percentiles"));
  const logs = selectMetricsLogs(
    runtime.getAllExecutionLogs(5000),
    readMetricsFilter(url),
  );
  return c.json(latencyPercentiles(window, logs, percentiles));
}

/**
 * `function_call_count_top_k`：调用次数最多的前 k 个函数。
 *
 * 另一个 `subscription_invalidations_top_k` 见下方独立 handler。
 */
function handleAppMetricsTopK(c: Context, runtime: Runtime): Response {
  const url = new URL(c.req.url);
  const window = parseMetricsWindow(url);
  const k = Number(url.searchParams.get("k") ?? 5);
  const logs = selectMetricsLogs(
    runtime.getAllExecutionLogs(5000),
    readMetricsFilter(url),
  );
  return c.json(functionCallCountTopK(window, logs, Number.isFinite(k) ? k : 5));
}

/**
 * `subscription_invalidations_top_k`：被该 mutation 触发失效的**表**排行。
 *
 * 这个接口语义上是「表名 → 每桶失效次数」，但 Vultro 的执行日志只记录了
 * 函数路径、没有记录本次事务改了哪些表（`ExecutionLog` 里没有 table 字段，
 * 补上需要给日志表加列并做迁移）。
 *
 * 因此这里返回空数组，让 dashboard 显示「暂无数据」。**不能**退化成按函数
 * 名排行：那个位置展示的是表名，填函数名会让用户以为存在这些表。
 * 前端对这个接口有 `if (!keys.length) return null` 的保护，空数组是安全的
 * （不同于 `latency_percentiles`，那里没有空 Map 保护，必须返回真实键）。
 */
function handleAppMetricsSubscriptionInvalidations(c: Context): Response {
  return c.json([]);
}

/** 解析 `percentiles` JSON 数组；非法输入退回 dashboard 默认的四个分位。 */
function readPercentiles(raw: string | null): number[] {
  const fallback = [50, 90, 95, 99];
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return fallback;
    const values = parsed
      .map((value) => Number(value))
      .filter((value) => Number.isFinite(value) && value > 0 && value <= 100);
    return values.length > 0 ? values : fallback;
  } catch {
    return fallback;
  }
}

/**
 * 官方 dashboard 的 app_metrics 接口。
 *
 * 真正的指标聚合（P50/P99、缓存命中率等）属于托管平台能力；这里提供
 * Logs 页需要的实时日志流，以及 Health 页调用到的接口的稳定空响应，
 * 避免 dashboard 因 404 一直报错。
 *
 * 已知的指标名在路由里分别注册；其余 `app_metrics/*` 统一落到兜底 handler
 * 返回空数组，dashboard 会显示「暂无数据」而不是报错。
 */
function handleAppMetricsLogs(c: Context, runtime: Runtime): Response {
  const url = new URL(c.req.url);
  const cursor = Number(c.req.query("cursor") ?? 0);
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
  const latest =
    entries.length > 0 ? Math.max(...entries.map((entry) => entry.timestamp * 1000)) : 0;
  return c.json({ entries, newCursor: Math.max(Date.now(), latest) });
}

/** 解析官方 app metrics 的 window 参数。 */
function parseMetricWindow(url: URL): { start: number; end: number; count: number } {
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
      count = Math.min(Math.max(Math.floor(window.num_buckets), 1), 240);
    }
  } catch {
    // 使用默认窗口。
  }
  return { start, end, count };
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
 * 最小平台 API 兼容层。
 *
 * 官方 dashboard 的 General / Usage Limits / Integrations 页会直接请求
 * deployment 根路径（不是 `_system/frontend/*`）。自托管版没有 Convex
 * Cloud 的计费 / 集成后端，这里返回稳定的空数据或成功响应，让页面可以
 * 正常打开而不是 toast 报错。
 */
async function handleSettingsApi(c: Context, runtime: Runtime): Promise<Response> {
  const path = c.req.path.replace(/^\/api\/v1(?=\/|$)/, "");
  if (path === "/list_usage_limits") {
    return c.json({ usageLimits: runtime.usageLimits.list() });
  }
  if (path === "/get_current_usage") {
    return c.json({
      metrics: currentUsageFromLogs(runtime.getAllExecutionLogs(5000)),
      seedStatus: "complete",
    });
  }
  if (path === "/pause_deployment" || path === "/unpause_deployment") {
    return c.json({ ok: true });
  }
  if (path === "/create_usage_limit") {
    const config = await readUsageLimitConfig(c.req.raw);
    return c.json(await runtime.usageLimits.create(config));
  }
  if (path.startsWith("/update_usage_limit/")) {
    const id = decodeURIComponent(path.slice("/update_usage_limit/".length));
    const config = await readUsageLimitConfig(c.req.raw);
    const updated = await runtime.usageLimits.update(id, config);
    return updated
      ? c.json(updated)
      : c.json({ code: "NotFound", message: "Usage limit not found" }, 404);
  }
  if (path.startsWith("/delete_usage_limit/")) {
    const id = decodeURIComponent(path.slice("/delete_usage_limit/".length));
    const removed = await runtime.usageLimits.remove(id);
    return removed
      ? c.json({ ok: true })
      : c.json({ code: "NotFound", message: "Usage limit not found" }, 404);
  }
  if (
    path === "/create_log_stream" ||
    path.startsWith("/update_log_stream/") ||
    path.startsWith("/delete_log_stream/")
  ) {
    return c.json({ ok: true });
  }
  if (path === "/data/list_active_syncs") return c.json({ syncs: [] });
  return c.json({ ok: true });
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
 *
 * `local` 来自平台层的真实连接来源，**不**看 hostname。
 */
function isSettingsRequest(
  request: Request,
  adminToken: string | undefined,
  local: boolean,
): boolean {
  // 与 isSystemRequest 一致：本机（真实连接来源）直接放行。
  if (local) return true;
  if (!adminToken) return false;
  const auth = request.headers.get("authorization") ?? "";
  const key = auth.startsWith("Convex ")
    ? auth.slice("Convex ".length).trim()
    : auth.startsWith("Bearer ")
      ? auth.slice("Bearer ".length).trim()
      : "";
  const headerKey = request.headers.get("x-vultro-admin-key") ?? "";
  return key === adminToken || headerKey === adminToken;
}

/**
 * 判断请求是否可以调用 `_system/frontend/*`。
 *
 * `local` 同样来自平台层，不再从 hostname 推断。
 */
function isSystemRequest(
  request: Request,
  adminToken: string | undefined,
  local: boolean,
): boolean {
  // 平台层基于**真实连接来源**声明的本机请求直接放行：
  // - Bun / Node dev 的 runtime 直接挂在 Vite middleware 上，连接来自本机；
  // - Cloudflare dev 的本地 workerd 由 Vite 插件注入 trust 变量。
  // 伪造 Host 头无法伪造这里的 `local`（见 HttpRequestContext.local 的注释），
  // 因此本地开发不再需要 VULTRO_ADMIN_TOKEN。
  if (local) return true;
  // 远端请求必须携带与 adminToken 匹配的凭据。
  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Convex ")) return false;
  const key = header.slice("Convex ".length).trim();
  return adminToken !== undefined && key === adminToken;
}

async function authenticateRequest(
  c: Context,
  runtime: Runtime,
): Promise<{ identity?: unknown; unauthorized?: boolean }> {
  if (!runtime.authEnabled) return {};
  const header = c.req.raw.headers.get("authorization");
  if (!header) return {};
  // Convex 客户端 / 自托管 dashboard 使用 `Authorization: Convex <deploy key>`，
  // 那不是用户 JWT；只有 Bearer 才走 JWT 验签。
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match?.[1]) return {};
  const identity = await runtime.authenticate(match[1]);
  if (!identity) return { unauthorized: true };
  return { identity };
}

async function handleQuery(
  c: Context,
  runtime: Runtime,
  identity?: unknown,
  allowSystem = false,
): Promise<Response> {
  const body = await parseBody(c.req.raw);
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
    return c.json({ status: "success", value: convexToJson(result), logLines });
  } catch (error) {
    return udfError(c, error);
  }
}

async function handleMutation(
  c: Context,
  runtime: Runtime,
  options: {
    public: boolean;
    identity?: unknown;
    allowSystem?: boolean;
    trustBodyIdentity?: boolean;
    trustBodyAllowSystem?: boolean;
  },
): Promise<Response> {
  const body = await parseBody(c.req.raw);
  const path = requirePath(body);
  const args = decodeArgs(body.args);
  const identity = options.trustBodyIdentity ? body.identity : options.identity;
  const allowSystem = options.trustBodyAllowSystem
    ? Boolean((body as { allowSystem?: unknown }).allowSystem)
    : options.allowSystem;
  const componentPath = typeof body.componentPath === "string" ? body.componentPath : "";
  // SyncDO 自己会广播 transition，因此内部 mutation 可以要求不重复通知。
  const notify = c.req.header("x-vultro-notify") !== "false";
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
    return c.json({
      status: "success",
      value: convexToJson(result),
      version,
      logLines,
    });
  } catch (error) {
    return udfError(c, error);
  }
}

async function handleAction(
  c: Context,
  runtime: Runtime,
  options: {
    public: boolean;
    identity?: unknown;
    allowSystem?: boolean;
    trustBodyIdentity?: boolean;
    trustBodyAllowSystem?: boolean;
  },
): Promise<Response> {
  const body = await parseBody(c.req.raw);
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
    return c.json({ status: "success", value: convexToJson(result), logLines });
  } catch (error) {
    return udfError(c, error);
  }
}

/** `/api/function` 的 args 是单个编码对象，而不是数组。 */
async function handleFunction(
  c: Context,
  runtime: Runtime,
  identity?: unknown,
  allowSystem = false,
): Promise<Response> {
  const body = await parseBody(c.req.raw);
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
    return c.json({
      status: "success",
      value: convexToJson(result.result),
      logLines: result.logLines ?? [],
    });
  } catch (error) {
    return udfError(c, error);
  }
}

/**
 * 批量执行 query，供 SyncDO 在一个 commit 后刷新所有订阅。
 *
 * 返回结果中的 value 已经完成 Convex JSON 编码，SyncDO 可以直接放进
 * `QueryUpdated.value` 发给客户端。
 */
async function handleQueryBatch(c: Context, runtime: Runtime): Promise<Response> {
  const body = (await parseBody(c.req.raw)) as {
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
      result ?? {
        path: query.path,
        ok: false,
        error: new Error("Component not mounted"),
      },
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

  return c.json({ results });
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

function udfError(c: Context, error: unknown): Response {
  const serialized = serializeError(error);
  return c.json(
    {
      status: "error",
      errorMessage: serialized.errorMessage,
      ...(serialized.errorData !== undefined ? { errorData: serialized.errorData } : {}),
      logLines: [],
    },
    UDF_ERROR_STATUS,
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
