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
 * The official `ConvexHttpClient` request format:
 *
 *   POST /api/query
 *   {
 *     "path": "messages:list",
 *     "format": "convex_encoded_json",
 *     "args": [{ ...convexToJson(args) }]
 *   }
 *
 * Success response:
 *
 *   { "status": "success", "value": <convex_encoded_json>, "logLines": [] }
 *
 * Error response:
 *
 *   { "status": "error", "errorMessage": "...", "errorData": <encoded>, "logLines": [] }
 *
 * Internal routes are also provided for SyncDO (the WebSocket layer):
 *   - POST /internal/query
 *   - POST /internal/mutation
 *   - POST /internal/action
 *   - POST /internal/query-batch
 *   - GET  /internal/version
 *
 * Internal routes skip the public/internal function check because SyncDO acts
 * for an already established client connection; public HTTP routes still reject
 * internal functions.
 */

/**
 * Convex UDF errors use the non-standard status code 560.
 *
 * Hono's `ContentfulStatusCode` only covers standard status codes and
 * `c.json(body, status)` requires that union, while the Convex protocol requires
 * 560, so assert here; Hono writes the status code as-is at runtime.
 */
const UDF_ERROR_STATUS = 560 as ContentfulStatusCode;

interface ApiRequestBody {
  path?: string;
  args?: unknown;
  format?: string;
  /** Component path, for example `counter`; carried by the Convex client on component function references. */
  componentPath?: string;
  /** Only used by /internal/*: the identity verified by SyncDO. */
  identity?: unknown;
}

export interface HttpApiOptions {
  /**
   * Admin token for the system UDFs. When set, `Authorization: Convex <token>`
   * is required to call the `_system/frontend/*` system UDFs.
   *
   * When unset this does **not** degrade to "localhost without a token": the
   * request hostname comes from the client-forgeable Host header, and judging the
   * source by it is a security hole (an external address sending
   * `Host: localhost` was observed receiving `/api/json_schemas` data). To allow
   * local access, the platform layer declares it explicitly through
   * `HttpRequestContext.local`.
   */
  adminToken?: string;
}

/**
 * Per-request platform context.
 *
 * Filled in by the adapter (`@vultro/runtime-cf` / `@vultro/runtime-bun`); the
 * kernel never infers it.
 */
export interface HttpRequestContext {
  /**
   * Whether this request came from the local machine (trusted).
   *
   * This **must** be based on the real connection source, for example Bun's
   * `server.requestIP()`; never derive it from the hostname / Host header.
   * Omit it when unsure (treated as untrusted).
   *
   * Requests with `local: true` pass the system endpoints directly — local
   * development no longer needs `VULTRO_ADMIN_TOKEN`. Under Cloudflare dev the
   * vite plugin injects `VULTRO_TRUST_LOCALHOST=true` into the dev config
   * (production builds do not include it, remote requests still need
   * credentials).
   */
  local?: boolean;
}

export interface HttpApi {
  (request: Request, context?: HttpRequestContext): Promise<Response>;
}

export function createHttpApi(runtime: Runtime, options: HttpApiOptions = {}): HttpApi {
  // Public API middleware attaches the verified identity to the context for the
  // handlers to read.
  //
  // `Bindings.local` is injected by `handle()` on every call from the platform
  // context — the second argument of Hono's `app.fetch(request, env)` is
  // Bindings, so no global variable is needed and concurrent requests cannot
  // pollute each other.
  const app = new Hono<{
    Variables: { identity?: unknown; local?: boolean };
    Bindings: { local?: boolean };
  }>();

  // Move "did this request come from the local machine" into Variables so every
  // handler reads it the same way.
  app.use("*", async (c, next) => {
    c.set("local", c.env?.local === true);
    await next();
  });

  // Chrome's Private Network Access (PNA): a page served from a public origin — the
  // hosted dashboard at dashboard-embedded.vultro.app connecting to a developer's
  // machine, for example — may only reach a loopback deployment when the preflight
  // response opts in with `Access-Control-Allow-Private-Network: true`. Without it
  // Chrome fails the request with "Permission was denied for this request to access
  // the loopback address space".
  //
  // The header is granted only when the request already comes from this machine
  // (`local`), i.e. exactly the trust the system endpoints use, so a deployed
  // instance never advertises it to remote callers. It must be registered before
  // the CORS middleware: `cors()` answers OPTIONS itself and never calls the
  // handlers behind it.
  app.use("*", async (c, next) => {
    await next();
    if (
      c.get("local") === true &&
      c.req.header("access-control-request-private-network") === "true"
    ) {
      c.header("Access-Control-Allow-Private-Network", "true");
    }
  });

  // CORS: use Hono's official middleware for preflight and response headers.
  //
  // The kernel API (/api/*, /internal/*, /_storage/*, /health, platform settings
  // endpoints) is open to any origin, matching the official Convex HTTP API.
  const corsMiddleware = cors({
    origin: "*",
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: ["authorization", "content-type", "convex-client"],
    exposeHeaders: ["content-type"],
  });
  app.use("*", corsMiddleware);

  // Publicly signed deployment keys. Convex Auth / self-hosted JWT clients use
  // them to verify access tokens issued by `ctx.auth.signJwt()`. The route is
  // mounted under the API prefix as well, so the URL is
  // `<cloudUrl>/.well-known/jwks.json`.
  app.get("/.well-known/jwks.json", async (c) => {
    const jwks = await runtime.deploymentJwks();
    return c.json(jwks, 200, {
      "cache-control": "public, max-age=300",
    });
  });
  // Platform API for the official dashboard's Deployment Settings / Integrations.
  //
  // These endpoints may be mounted at the deployment root (/create_usage_limit)
  // or under `/api/v1`. A prefix-agnostic registration helper registers the auth
  // middleware and handler twice, preventing a sub-app mounted at `/` from
  // turning its `use("*")` into global middleware.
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

  // Uniform auth for system endpoints: `Authorization: Convex <admin key>` or
  // localhost.
  //
  // The dashboard's schema / shapes / usage / app_metrics rely on it. Wrapping it
  // as Hono middleware instead of around each handler means:
  // - auth is decoupled from business handling, so handlers only care about their
  //   own logic;
  // - unauthorized requests get a 403 before entering the handler, so no time is
  //   wasted parsing the body;
  // - adding a system endpoint only needs `app.use(...)` on its path, so auth can
  //   never be forgotten.
  const requireSystem = async (c: Context, next: () => Promise<void>) => {
    if (!isSystemRequest(c.req.raw, options.adminToken, c.get("local") === true)) {
      return c.json({ message: "Permission denied" }, 403);
    }
    await next();
  };
  app.use("/api/json_schemas", requireSystem);
  app.use("/api/shapes2", requireSystem);
  app.use("/api/usage", requireSystem);
  // `/api/app_metrics/*` covers the base path and every subpath, equivalent to
  // the previous startsWith check.
  app.use("/api/app_metrics/*", requireSystem);

  // The official dashboard's json_schemas: Settings / S3 export uses it to list tables.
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

  // The official dashboard's shapes2: Data / Schema pages use it to suggest a schema.
  app.get("/api/shapes2", (c) => {
    const componentName = c.req.query("component") ?? "";
    const target = componentName ? runtime.components.get(componentName) : runtime;
    return c.json(target ? shapesJson(target) : {});
  });

  // Function call / log usage summary, shared by the dashboard and ops scripts.
  app.get("/api/usage", (c) => c.json({ ok: true, ...runtime.usageStats(500) }));

  // The official dashboard's app metrics / log stream endpoints.
  //
  // Every known metric must return the **exact shape** the dashboard expects and
  // cannot just be `[]`: when parsing `latency_percentiles` the frontend calls
  // `n.get([...n.keys()][0]).entries()`, and an empty Map makes `s[0]` undefined
  // and throws
  // `TypeError: Cannot read properties of undefined (reading 'entries')`.
  // See the file header of `app-metrics.ts` for the protocol.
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
  // The fallback still returns `[]`: the dashboard has more metrics than are
  // enumerated here, and an empty array is the only shape it handles safely
  // (those charts all check the length). The enumerated endpoints are registered
  // separately above.
  app.all("/api/app_metrics/*", (c) => c.json([]));

  // File storage: upload URLs come from ctx.storage.generateUploadUrl() and
  // download URLs from ctx.storage.getUrl(). Both hit the DO directly.
  app.all("/_storage/upload", (c) =>
    runtime.handleStorageUpload(c.req.raw, c.req.query("token") ?? ""),
  );
  app.all("/_storage/file/:storageId", (c) =>
    runtime.handleStorageDownload(
      // Hono already URL-decodes path parameters, so do not decode again here,
      // otherwise doubly encoded IDs such as `%252F` would be restored wrongly.
      c.req.param("storageId"),
      c.req.query("component") ?? undefined,
    ),
  );

  // The public HTTP API parses the Bearer token uniformly; an invalid token gets
  // a 401 and the function is never executed anonymously.
  //
  // Middleware instead of repeating the parsing in every handler: only the public
  // API needs a JWT, while `/internal/*` and the dashboard platform endpoints use
  // their own auth.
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

  // Custom Query entry point of the official dashboard / CLI. The adminKey in the
  // body is checked against the local or configured admin token. As in Concave,
  // only already generated / built queries are executed; arbitrary JavaScript
  // source is not accepted.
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
  // The Convex self-hosted dashboard probes this endpoint on sign-in.
  // An empty allowedOps means "connection is allowed, but there is no granular
  // operation allowlist"; actual write permission is still controlled by the
  // dashboard's own admin token / read-only flag.
  app.all("/api/check_admin_key", (c) => c.json({ allowedOps: [], isReadOnly: false }));

  // SyncDO internal routes: skip the public/internal function check because
  // SyncDO acts for an already established client connection; external HTTP
  // cannot reach /internal/* (the Worker does not forward it).
  app.all("/internal/query", (c) => handleQuery(c, runtime));
  app.all("/internal/mutation", (c) => handleMutation(c, runtime, { public: false }));
  app.all("/internal/action", (c) => handleAction(c, runtime, { public: false }));
  // SyncDO acts for an already established client connection: still enforced as
  // public, but the JWT-verified identity may be passed in the body (external
  // HTTP cannot reach /internal/*).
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

  // Remote document store endpoints for the isolated UDF worker. Only reachable
  // through the Worker's service binding; the default Worker routes do not expose
  // /internal/*.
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

  // Custom HTTP actions declared in convex/http.ts.
  //
  // They must come after the kernel routes and before the 404: Hono matches in
  // registration order, so kernel routes registered earlier win and user routes
  // only take the remaining paths (equivalent to the previous `reserved` check).
  app.all("*", async (c) => {
    const url = new URL(c.req.url);
    const match = runtime.lookupHttpAction(url.pathname, c.req.method);
    if (match) return await runtime.runHttpAction(match, c.req.raw);
    return c.json({ error: `Unknown route: ${url.pathname}` }, 404);
  });

  // Uncaught framework errors (JSON parsing, argument validation, ...) return
  // 400; user function errors are converted to the Convex error format (560) in
  // their own handlers.
  app.onError((error, c) =>
    c.json({ status: "error", errorMessage: errorMessage(error), logLines: [] }, 400),
  );

  return async function handle(
    request: Request,
    context: HttpRequestContext = {},
  ): Promise<Response> {
    // Collapse duplicated leading slashes.
    //
    // The official dashboard concatenates request URLs
    // (`deploymentUrl + "/api/shapes2"`), so a deployment URL with a trailing
    // slash (`http://host:8787/`) produces `//api/shapes2`. Hono matches
    // literally and would 404; normalize before routing so both spellings are
    // equivalent (production does not auto-307 like Vite).
    const url = new URL(request.url);
    if (url.pathname.startsWith("//")) {
      url.pathname = url.pathname.replace(/^\/{2,}/, "/");
      request = new Request(url, request);
    }
    // `context.local` is provided by the adapter from the real connection source
    // (see `HttpRequestContext`). Pass it through Hono's Bindings instead of a
    // module-level variable, which would leak state across concurrent requests.
    return await app.fetch(request, { local: context.local === true });
  };
}

/**
 * Parses the dashboard's metric filter from the query parameters.
 *
 * - `path` is the function identifier (`todos:list`), matching `ExecutionLog.path`;
 * - `componentPath` only appears for component functions; omitted means the root component;
 * - `udfType` is `Query` / `Mutation` / `Action` / `HttpAction`.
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
 * `udf_rate`: call count (`metric=invocations`) or error count (`metric=errors`).
 *
 * The dashboard treats the returned value as a **per-second rate** and multiplies
 * it by the bucket length; the unit conversion happens in `udfRate` in
 * `app-metrics.ts`.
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

/** `cache_hit_percentage`: Vultro does not cache queries, so the hit rate is always 0. */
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
 * `latency_percentiles`: execution duration percentiles.
 *
 * This endpoint must return a non-empty Map, otherwise the dashboard frontend
 * throws `TypeError: Cannot read properties of undefined (reading 'entries')`.
 * When no percentiles are requested it falls back to the dashboard defaults
 * P50/P90/P95/P99.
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
 * `function_call_count_top_k`: the top k functions by call count.
 *
 * The other endpoint, `subscription_invalidations_top_k`, has its own handler below.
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
 * `subscription_invalidations_top_k`: ranking of the **tables** invalidated by the
 * mutation.
 *
 * Semantically this endpoint is "table name → invalidations per bucket", but
 * Vultro's execution log only records the function path, not which tables the
 * transaction touched (`ExecutionLog` has no table field, and adding one needs a
 * log table column plus a migration).
 *
 * It therefore returns an empty array so the dashboard shows "no data". It must
 * **not** degrade into a ranking by function name: that slot displays table
 * names, and function names would make users believe those tables exist. The
 * frontend guards this endpoint with `if (!keys.length) return null`, so an empty
 * array is safe (unlike `latency_percentiles`, which has no empty-Map guard and
 * must return real keys).
 */
function handleAppMetricsSubscriptionInvalidations(c: Context): Response {
  return c.json([]);
}

/** Parses the `percentiles` JSON array; invalid input falls back to the dashboard's four defaults. */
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
 * The official dashboard's app_metrics endpoints.
 *
 * Real metric aggregation (P50/P99, cache hit rate, ...) is a capability of the
 * hosted platform; here we provide the live log stream the Logs page needs and the
 * stable empty responses for the endpoints the Health page calls, so the dashboard
 * does not keep erroring on 404s.
 *
 * Known metric names are registered as separate routes above; every other
 * `app_metrics/*` path falls through to the fallback handler returning an empty
 * array, which the dashboard renders as "no data" instead of an error.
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

/** Parses the window parameter of the official app metrics. */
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
    // Use the default window.
  }
  return { start, end, count };
}

/** Builds an all-zero time series from the window parameter. */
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
    // Use the default window.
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
 * Minimal platform API compatibility layer.
 *
 * The General / Usage Limits / Integrations pages of the official dashboard
 * request the deployment root directly (not `_system/frontend/*`). The self-hosted
 * version has no Convex Cloud billing / integration backend, so return stable
 * empty data or success responses that let the pages open instead of showing a
 * toast error.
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

/** Parses a usage limit request body; invalid fields return 400 for the caller to handle. */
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
 * Auth for the settings / integration API.
 *
 * The official dashboard may send `Authorization: Bearer <admin key>` while
 * `_system/frontend/*` uses `Convex <admin key>`; both are accepted here.
 *
 * `local` comes from the platform's real connection source and does **not** look
 * at the hostname.
 */
function isSettingsRequest(
  request: Request,
  adminToken: string | undefined,
  local: boolean,
): boolean {
  // Same as isSystemRequest: local (real connection source) is always allowed.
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
 * Whether the request may call `_system/frontend/*`.
 *
 * `local` likewise comes from the platform layer and is no longer inferred from
 * the hostname.
 */
function isSystemRequest(
  request: Request,
  adminToken: string | undefined,
  local: boolean,
): boolean {
  // Requests the platform layer declares local based on the **real connection
  // source** are allowed directly:
  // - the Bun / Node dev runtime is mounted on Vite middleware, so connections
  //   come from the local machine;
  // - Cloudflare dev's local workerd gets a trust variable injected by the Vite
  //   plugin.
  // A forged Host header cannot forge this `local` (see the HttpRequestContext.local
  // comment), so local development no longer needs VULTRO_ADMIN_TOKEN.
  if (local) return true;
  // Remote requests must carry credentials matching adminToken.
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
  // Convex clients / the self-hosted dashboard use
  // `Authorization: Convex <deploy key>`, which is not a user JWT; only Bearer
  // goes through JWT verification.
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
  // SyncDO broadcasts the transition itself, so internal mutations can ask for no
  // duplicate notification.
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

/** The args of `/api/function` are a single encoded object, not an array. */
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
 * Runs a batch of queries, used by SyncDO to refresh all subscriptions after a
 * commit.
 *
 * The values in the response are already Convex JSON encoded, so SyncDO can put
 * them straight into `QueryUpdated.value` for the client.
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

  // Split the batch into "runnable" and "argument decoding failed" groups.
  // A decode failure must not stop the other queries from refreshing.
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

  // All queries in the batch share one read-only transaction so they see a
  // consistent snapshot. `publicOnly: true` again prevents clients from
  // subscribing to internal queries with a forged udfPath.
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
// Helpers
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
 * Decodes Convex arguments.
 *
 * The official client wraps the arguments in an array: `args: [convexToJson(args)]`.
 * `/api/function` passes the encoded object directly. `asObject` distinguishes the two.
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
