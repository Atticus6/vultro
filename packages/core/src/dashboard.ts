import { listComponentInfo } from "./components.ts";
import type { Runtime } from "./runtime.ts";
import { convexToJson, jsonToConvex, serializeError, type AnyValidator } from "./values.ts";
import { currentUsageFromLogs } from "./usage-limits.ts";

/**
 * ============================================================================
 * Embedded Dashboard API
 * ============================================================================
 *
 * 这个文件只提供 dashboard API，不再内嵌任何 HTML 或本地页面：
 * 唯一的 UI 是纯前端应用 `apps/dashboard-embedded`，它兼容 Convex 的
 * `https://dashboard-embedded.convex.dev/` 嵌入协议（postMessage 凭据），
 * 可以独立打开，也可以被宿主页面用 iframe 嵌入。
 *
 *   GET  /_dashboard/api/session     -> 是否需要 admin key / 是否只读
 *   GET  /_dashboard/api/schema      -> 表、字段校验器、索引
 *   GET  /_dashboard/api/tables      -> 表列表 + 文档数量
 *   GET  /_dashboard/api/tables/:t   -> 分页 / 搜索文档
 *   POST /_dashboard/api/tables/:t/insert|patch|delete|clear
 *   GET  /_dashboard/api/functions   -> 函数列表
 *   POST /_dashboard/api/functions/run
 *   GET  /_dashboard/api/logs        -> 最近执行日志
 *   GET  /_dashboard/api/analytics
 *   GET  /_dashboard/api/schedules                 -> ctx.scheduler 任务
 *   GET  /_dashboard/api/storage                   -> ctx.storage 文件
 *   GET  /_dashboard/api/components（占位）
 *
 * 安全策略：
 * - 本地开发默认不需要 token，拥有完整读写权限；
 * - 配置 `adminToken` 后，除 `/session` 外的 API 都要求
 *   `x-vultro-admin-key` / `Authorization: Bearer <token>`；
 * - `readOnly: true` 时只允许查询和读表，写入与 mutation/action 被拒绝；
 * - 跨域访问：配置了 token 时允许任意前端来源（token 是权限边界），
 *   未配置 token 时只允许 `allowedOrigins` 白名单，避免任意网页读取本地数据。
 */

/** 默认允许跨域访问的开发前端（`apps/dashboard-embedded` 的 Vite dev server）。 */
const DEFAULT_DASHBOARD_ORIGINS = ["http://localhost:5174", "http://127.0.0.1:5174"];

export interface DashboardOptions {
  /** 是否启用 dashboard；默认 true。 */
  enabled?: boolean;
  /** 设置后，dashboard API 需要该 token。 */
  adminToken?: string;
  /** 只读模式：禁止写表、清空表、运行 mutation/action。 */
  readOnly?: boolean;
  /**
   * 允许跨域访问 dashboard API 的前端 origin 列表。
   *
   * 默认只包含本地 dashboard dev server（`http://localhost:5174`）。
   * 部署独立前端后，通过 `VULTRO_DASHBOARD_ORIGINS`（逗号分隔）或这个选项
   * 加入实际 origin；配置了 `adminToken` 时不再限制来源。
   */
  allowedOrigins?: string[];
  /** 是否返回 CORS 头；默认 true。 */
  cors?: boolean;
  /** 存储后端状态（SQLite / R2 / D1），由 Cloudflare 入口注入。 */
  backends?: () => Promise<Record<string, unknown>> | Record<string, unknown>;
  /** 立即把当前 deployment 写穿到 D1。 */
  persistD1?: () => Promise<unknown>;
  /** 从 D1 恢复当前 deployment（破坏性）。 */
  restoreD1?: () => Promise<unknown>;
  /** SyncDO 分片状态（shard 数、每个 shard 的版本 / 连接数）。 */
  syncShards?: () => Promise<Record<string, unknown>> | Record<string, unknown>;
}

export class DashboardService {
  constructor(
    private readonly runtime: Runtime,
    private readonly options: DashboardOptions = {},
  ) {}

  get enabled(): boolean {
    return this.options.enabled !== false;
  }

  get authRequired(): boolean {
    return typeof this.options.adminToken === "string" && this.options.adminToken.length > 0;
  }

  get readOnly(): boolean {
    return this.options.readOnly === true;
  }

  async handle(request: Request): Promise<Response> {
    if (!this.enabled) return jsonResponse({ error: "Dashboard is disabled" }, 404);

    const url = new URL(request.url);
    const path = url.pathname;

    // 不再提供 `/_dashboard` 本地页面：唯一入口是独立前端；
    // 这里只处理 API，未知路径返回 JSON 404。
    if (!path.startsWith("/_dashboard/api/")) {
      return jsonResponse({ error: "Not found" }, 404);
    }

    // 跨域前端（例如 dashboard-embedded 部署在 Pages 上）先发 OPTIONS 预检，
    // 这里只放行白名单来源，具体数据请求仍然要过 token / localhost 检查。
    if (request.method === "OPTIONS") return this.corsPreflight(request);

    const route = path.slice("/_dashboard/api/".length);
    try {
      const response =
        route === "session"
          ? await this.handleSession(request)
          : !this.isAuthorized(request)
            ? jsonResponse({ ok: false, error: "Unauthorized" }, 401)
            : await this.handleApi(request, route, url);
      return this.withCors(request, response);
    } catch (error) {
      const serialized = serializeError(error);
      return this.withCors(
        request,
        jsonResponse(
          {
            ok: false,
            error: serialized.errorMessage,
            ...(serialized.errorData !== undefined ? { errorData: serialized.errorData } : {}),
          },
          400,
        ),
      );
    }
  }

  // --------------------------------------------------------------------------
  // CORS：供独立前端 / 嵌入页面跨域调用
  // --------------------------------------------------------------------------

  /**
   * 判断是否给该请求返回 CORS 头，并返回允许的 origin。
   *
   * 这里不直接返回 `*`：未配置 adminToken 时 dashboard 只信任 localhost 后端，
   * 如果对任意来源开放 CORS，任何网页都能读取本地开发者的数据。因此：
   * - 配置了 token：token 本身就是权限边界，允许任意前端来源（包括自托管 UI）；
   * - 未配置 token：只允许配置的 UI 来源（默认本地 5174 dev server）。
   */
  private allowedCorsOrigin(request: Request): string | null {
    if (this.options.cors === false) return null;
    const origin = request.headers.get("origin");
    if (!origin) return null;
    if (this.authRequired) return origin;

    const allowed = this.options.allowedOrigins ?? DEFAULT_DASHBOARD_ORIGINS;
    let normalized: string;
    try {
      normalized = new URL(origin).origin;
    } catch {
      return null;
    }
    const permitted = allowed.some((value) => {
      try {
        return new URL(value).origin === normalized;
      } catch {
        return false;
      }
    });
    return permitted ? origin : null;
  }

  /** 给 API 响应补上 CORS 头；不允许的来源保持原样。 */
  private withCors(request: Request, response: Response): Response {
    const origin = this.allowedCorsOrigin(request);
    if (!origin) return response;

    const headers = new Headers(response.headers);
    headers.set("access-control-allow-origin", origin);
    headers.set("access-control-expose-headers", "content-type");
    headers.append("vary", "Origin");
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  /** 处理 OPTIONS 预检；不允许的来源返回 403，不泄露任何数据。 */
  private corsPreflight(request: Request): Response {
    const origin = this.allowedCorsOrigin(request);
    if (!origin) return new Response(null, { status: 403 });

    const headers: Record<string, string> = {
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers":
        "authorization, content-type, x-vultro-admin-key, convex-client",
      "access-control-max-age": "600",
      vary: "Origin",
    };

    // Chrome 的 Private Network Access：公网页面（例如 Convex 官方的
    // dashboard-embedded.convex.dev）访问 localhost 时必须显式允许，
    // 否则预检会以 “loopback address space” 失败。生产部署通常不需要，
    // 但加上这个响应头可以支持本地对比测试。
    if (request.headers.get("access-control-request-private-network") === "true") {
      headers["access-control-allow-private-network"] = "true";
    }

    return new Response(null, { status: 204, headers });
  }

  // --------------------------------------------------------------------------
  // 认证
  // --------------------------------------------------------------------------

  /**
   * 是否需要认证。
   *
   * 默认只允许本机访问未设 token 的 dashboard API；非 localhost 请求必须
   * 配置 `adminToken`，否则 API 一律 401。
   */
  private authRequiredFor(request: Request): boolean {
    if (this.authRequired) return true;
    return !isLocalHost(new URL(request.url).hostname);
  }

  private isAuthorized(request: Request): boolean {
    if (!this.authRequiredFor(request)) return true;
    if (!this.authRequired) return false;
    const authorization = request.headers.get("authorization") ?? "";
    const bearer = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    const headerKey = request.headers.get("x-vultro-admin-key") ?? "";
    return bearer === this.options.adminToken || headerKey === this.options.adminToken;
  }

  private async handleSession(request: Request): Promise<Response> {
    if (request.method === "GET") {
      return jsonResponse({
        ok: true,
        authRequired: this.authRequiredFor(request),
        readOnly: this.readOnly,
        version: this.runtime.version,
      });
    }
    if (request.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }
    if (!this.authRequired) {
      if (isLocalHost(new URL(request.url).hostname)) return jsonResponse({ ok: true });
      return jsonResponse(
        {
          ok: false,
          error:
            "Dashboard 在非 localhost 请求上需要配置 VULTRO_ADMIN_TOKEN，当前服务端未配置",
        },
        401,
      );
    }
    const body = await readBody(request);
    const key =
      typeof body.adminKey === "string"
        ? body.adminKey
        : typeof body.token === "string"
          ? body.token
          : "";
    if (key !== this.options.adminToken) {
      return jsonResponse({ ok: false, error: "Invalid admin key" }, 401);
    }
    return jsonResponse({ ok: true });
  }

  // --------------------------------------------------------------------------
  // API 路由
  // --------------------------------------------------------------------------

  private async handleApi(request: Request, route: string, url: URL): Promise<Response> {
    const segments = route.split("/").filter(Boolean);

    if (segments[0] === "schema" && segments.length === 1 && request.method === "GET") {
      return jsonResponse({ ok: true, ...this.schemaSnapshot() });
    }

    if (segments[0] === "functions") {
      if (segments.length === 1 && request.method === "GET") {
        return jsonResponse({
          ok: true,
          functions: this.runtime.registry
            .list()
            .filter((fn) => !fn.isSystem)
            .map((fn) => ({
            path: fn.path,
            module: fn.module,
            exportName: fn.exportName,
            kind: fn.kind,
            public: fn.isPublic,
          })),
        });
      }
      if (segments[1] === "run" && request.method === "POST") {
        return this.handleRunFunction(request);
      }
    }

    if (segments[0] === "logs") {
      if (segments.length === 1 && request.method === "GET") {
        return this.handleLogs(url);
      }
      if (segments[1] === "clear" && request.method === "POST") {
        this.requireWritable();
        this.runtime.clearExecutionLogs();
        return jsonResponse({ ok: true });
      }
    }

    if (segments[0] === "analytics" && request.method === "GET") {
      return jsonResponse({ ok: true, ...(await this.analyticsSnapshot()) });
    }

    if (segments[0] === "snapshots") {
      return await this.handleSnapshots(request, segments);
    }

    if (segments[0] === "history" && request.method === "GET") {
      const table = url.searchParams.get("table") ?? undefined;
      const op = url.searchParams.get("op") ?? undefined;
      const docId = url.searchParams.get("docId") ?? undefined;
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const result = await this.runtime.listHistoryAsync({
        ...(table ? { table } : {}),
        ...(op === "insert" || op === "update" || op === "delete" ? { op } : {}),
        ...(docId ? { docId } : {}),
        limit: Number.isFinite(limit) ? limit : 50,
        offset: Number.isFinite(offset) ? offset : 0,
      });
      return jsonResponse({ ok: true, ...result });
    }

    if (segments[0] === "schedules") {
      return await this.handleSchedules(request, segments, url);
    }

    if (segments[0] === "storage") {
      return await this.handleStorage(request, segments);
    }

    if (segments[0] === "components" && request.method === "GET") {
      return jsonResponse({
        ok: true,
        supported: true,
        items: listComponentInfo(this.runtime),
      });
    }

    if (segments[0] === "backends" && request.method === "GET") {
      return jsonResponse({
        ok: true,
        ...(this.options.backends ? await this.options.backends() : {
          sql: { kind: "durable-object-sqlite", configured: true },
          r2: { configured: false },
          d1: { configured: false },
        }),
      });
    }

    if (segments[0] === "backends" && segments[1] === "d1") {
      this.requireWritable();
      if (segments[2] === "persist" && request.method === "POST") {
        const summary = await this.options.persistD1?.();
        return jsonResponse({ ok: true, summary });
      }
      if (segments[2] === "restore" && request.method === "POST") {
        const result = await this.options.restoreD1?.();
        return jsonResponse({ ok: true, result });
      }
    }

    if (segments[0] === "sync-shards" && request.method === "GET") {
      return jsonResponse({
        ok: true,
        ...(this.options.syncShards
          ? await this.options.syncShards()
          : { shards: 1, configured: false, items: [] }),
      });
    }

    if (segments[0] === "project") {
      if (segments.length === 1 && request.method === "GET") {
        return jsonResponse({ ok: true, project: this.runtime.project.getSettings() });
      }
      if (segments.length === 1 && request.method === "PATCH") {
        this.requireWritable();
        const body = await readBody(request);
        const project = await this.runtime.project.updateSettings({
          name: typeof body.name === "string" ? body.name : undefined,
          projectName:
            typeof body.projectName === "string" ? body.projectName : undefined,
          teamName: typeof body.teamName === "string" ? body.teamName : undefined,
        });
        return jsonResponse({ ok: true, project });
      }
      if (segments[1] === "usage" && segments[2] === "cloud" && request.method === "GET") {
        return jsonResponse({ ok: true, ...(await this.runtime.project.fetchCloudUsage()) });
      }
      if (segments[1] === "cloud-account" && request.method === "GET") {
        return jsonResponse({
          ok: true,
          ...(await this.runtime.project.fetchCloudAccount()),
        });
      }
      if (segments[1] === "usage" && segments.length === 2 && request.method === "GET") {
        return jsonResponse({
          ok: true,
          project: this.runtime.project.getSettings(),
          usage: this.runtime.usageStats(500).totals,
          current: currentUsageFromLogs(this.runtime.getAllExecutionLogs(5000)),
          limits: this.runtime.usageLimits.list(),
          disabled: this.runtime.usageLimits.checkDisabled(
            this.runtime.getAllExecutionLogs(5000),
          ),
        });
      }
      if (segments[1] === "domains") {
        if (segments.length === 2 && request.method === "GET") {
          return jsonResponse({
            ok: true,
            domains: this.runtime.project.listDomains(),
          });
        }
        if (segments.length === 2 && request.method === "POST") {
          this.requireWritable();
          const body = await readBody(request);
          if (typeof body.domain !== "string") {
            return jsonResponse({ error: "Missing domain" }, 400);
          }
          try {
            const domain = await this.runtime.project.addDomain(body.domain);
            return jsonResponse({ ok: true, domain });
          } catch (error) {
            return jsonResponse(
              { error: error instanceof Error ? error.message : String(error) },
              400,
            );
          }
        }
        if (segments.length === 3 && segments[2] === "config" && request.method === "GET") {
          return jsonResponse({
            ok: true,
            config: this.runtime.project.getCloudflareConfig(),
          });
        }
        if (segments.length === 4 && segments[3] === "verify" && request.method === "POST") {
          this.requireWritable();
          const domain = decodeURIComponent(segments[2] ?? "");
          const result = await this.runtime.project.verifyDomain(domain);
          return jsonResponse({ ok: result.ok, result }, result.ok ? 200 : 202);
        }
        if (segments.length === 4 && segments[3] === "delete" && request.method === "POST") {
          this.requireWritable();
          const domain = decodeURIComponent(segments[2] ?? "");
          const removed = await this.runtime.project.removeDomain(domain);
          return removed
            ? jsonResponse({ ok: true })
            : jsonResponse({ ok: false, error: "Domain not found" }, 404);
        }
      }
    }

    if (segments[0] === "usage" && request.method === "GET") {
      return jsonResponse({ ok: true, ...this.runtime.usageStats(500) });
    }

    if (segments[0] === "tables") {
      return this.handleTables(request, segments, url);
    }

    return jsonResponse({ error: `Unknown dashboard route: ${route}` }, 404);
  }

  /**
   * Deployment 快照 API。
   *
   * GET  /_dashboard/api/snapshots                 快照列表
   * POST /_dashboard/api/snapshots                 创建快照 { label? }
   * GET  /_dashboard/api/snapshots/:id             下载快照 JSON
   * POST /_dashboard/api/snapshots/:id/restore     恢复快照
   * POST /_dashboard/api/snapshots/:id/delete      删除快照
   * POST /_dashboard/api/snapshots/import          上传并恢复快照
   */
  private async handleSnapshots(
    request: Request,
    segments: string[],
  ): Promise<Response> {
    if (segments.length === 1 && request.method === "GET") {
      return jsonResponse({ ok: true, snapshots: this.runtime.snapshots.list() });
    }

    if (segments.length === 1 && request.method === "POST") {
      this.requireWritable();
      const body = await readBody(request);
      const label = typeof body.label === "string" ? body.label.trim() : "";
      const snapshot = await this.runtime.snapshots.create(label);
      return jsonResponse({ ok: true, snapshot });
    }

    if (segments[1] === "import" && request.method === "POST") {
      this.requireWritable();
      const body = await readBody(request);
      const result = await this.runtime.snapshots.restore(body as never);
      return jsonResponse({ ok: true, result });
    }

    const id = segments[1] ? decodeURIComponent(segments[1]) : "";
    if (!id) return jsonResponse({ error: "Missing snapshot id" }, 400);
    const action = segments[2];

    if (request.method === "GET" && !action) {
      const raw = this.runtime.snapshots.raw(id);
      if (raw === null) {
        return jsonResponse({ ok: false, error: "Snapshot not found" }, 404);
      }
      return new Response(raw, {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "content-disposition": `attachment; filename="vultro-snapshot-${id}.json"`,
          "cache-control": "no-store",
        },
      });
    }

    if (request.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }
    this.requireWritable();

    if (action === "restore") {
      const result = await this.runtime.snapshots.restore(id);
      return jsonResponse({ ok: true, result });
    }
    if (action === "delete") {
      const removed = this.runtime.snapshots.remove(id);
      if (!removed) return jsonResponse({ ok: false, error: "Snapshot not found" }, 404);
      return jsonResponse({ ok: true });
    }

    return jsonResponse({ error: "Unknown snapshot action" }, 404);
  }

  /**
   * 计划任务 API。
   *
   * GET  /_dashboard/api/schedules?state=&limit=&offset=
   * POST /_dashboard/api/schedules/:id/cancel
   * POST /_dashboard/api/schedules/:id/run
   * POST /_dashboard/api/schedules/:id/delete
   */
  private async handleSchedules(
    request: Request,
    segments: string[],
    url: URL,
  ): Promise<Response> {
    if (segments.length === 1 && request.method === "GET") {
      const state = url.searchParams.get("state") ?? undefined;
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const result = this.runtime.listAllScheduledJobs({
        ...(state ? { state: state as never } : {}),
        limit: Number.isFinite(limit) ? limit : 50,
        offset: Number.isFinite(offset) ? offset : 0,
      });
      return jsonResponse({ ok: true, ...result, crons: this.runtime.listCrons() });
    }

    const id = segments[1] ? decodeURIComponent(segments[1]) : "";
    const action = segments[2];
    if (!id) return jsonResponse({ error: "Missing scheduled job id" }, 400);

    if (request.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }
    this.requireWritable();

    if (action === "cancel") {
      const cancelled = await this.runtime.cancelScheduledJob(id);
      if (!cancelled) {
        return jsonResponse({ ok: false, error: "Job is not pending" }, 409);
      }
      return jsonResponse({ ok: true });
    }
    if (action === "run") {
      const existing = this.runtime.scheduler.get(id);
      if (!existing) return jsonResponse({ ok: false, error: "Job not found" }, 404);
      if (existing.state !== "pending") {
        return jsonResponse(
          { ok: false, error: `Job is ${existing.state}, not pending` },
          409,
        );
      }
      const job = await this.runtime.runScheduledJobNow(id);
      return jsonResponse({ ok: true, job });
    }
    if (action === "delete") {
      const removed = await this.runtime.removeScheduledJob(id);
      if (!removed) return jsonResponse({ ok: false, error: "Job not found" }, 404);
      return jsonResponse({ ok: true });
    }

    return jsonResponse({ error: "Unknown schedules action" }, 404);
  }

  /**
   * 文件存储 API。
   *
   * GET  /_dashboard/api/storage?limit=&offset=
   * POST /_dashboard/api/storage/upload           （raw body）
   * GET  /_dashboard/api/storage/:id              元数据 + URL
   * GET  /_dashboard/api/storage/:id/raw          文件内容
   * POST /_dashboard/api/storage/:id/delete
   */
  private async handleStorage(request: Request, segments: string[]): Promise<Response> {
    if (segments.length === 1 && request.method === "GET") {
      return jsonResponse({ ok: true, ...this.runtime.storage.list() });
    }

    if (segments[1] === "upload" && request.method === "POST") {
      this.requireWritable();
      const body = await request.arrayBuffer();
      if (body.byteLength === 0) {
        return jsonResponse({ ok: false, error: "Upload body is empty" }, 400);
      }
      const storageId = await this.runtime.storage.store(new Uint8Array(body), {
        contentType: request.headers.get("content-type") ?? undefined,
      });
      return jsonResponse({
        ok: true,
        file: {
          ...this.runtime.storage.getMetadata(storageId),
          url: this.runtime.storage.getUrl(storageId),
        },
      });
    }

    const id = segments[1] ? decodeURIComponent(segments[1]) : "";
    if (!id) return jsonResponse({ error: "Missing storage id" }, 400);
    const action = segments[2];

    if (request.method === "GET" && action === "raw") {
      return await this.runtime.storage.handleDownload(id);
    }
    if (request.method === "GET" && !action) {
      const metadata = this.runtime.storage.getMetadata(id);
      if (!metadata) return jsonResponse({ ok: false, error: "File not found" }, 404);
      return jsonResponse({
        ok: true,
        file: { ...metadata, url: this.runtime.storage.getUrl(id) },
      });
    }
    if (request.method === "POST" && action === "delete") {
      this.requireWritable();
      const deleted = await this.runtime.storage.delete(id);
      if (!deleted) return jsonResponse({ ok: false, error: "File not found" }, 404);
      return jsonResponse({ ok: true });
    }

    return jsonResponse({ error: "Unknown storage action" }, 404);
  }

  private async handleTables(
    request: Request,
    segments: string[],
    url: URL,
  ): Promise<Response> {
    if (segments.length === 1 && request.method === "GET") {
      const tables = this.runtime.schema.tables.size;
      return jsonResponse({
        ok: true,
        tables: await Promise.all(
          [...this.runtime.schema.tables.values()].map(async (table) => ({
            name: table.name,
            count: await this.runtime.countDocumentsAsync(table.name),
            indexes: [...table.indexes.values()].map((index) => ({
              name: index.name,
              fields: index.fields,
              virtual: index.virtual === true,
            })),
          })),
        ),
        totalTables: tables,
      });
    }

    if (segments.length < 2) {
      return jsonResponse({ error: "Missing table name" }, 400);
    }

    const tableName = decodeURIComponent(segments[1]!);
    const action = segments[2];

    if (!action && request.method === "GET") {
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const offset = Number(url.searchParams.get("offset") ?? 0);
      const search = url.searchParams.get("search") ?? "";
      const result = await this.runtime.listDocuments(tableName, {
        limit,
        offset,
        search,
      });
      return jsonResponse({
        ok: true,
        table: tableName,
        total: result.total,
        limit: result.limit,
        offset: result.offset,
        documents: result.docs.map((doc) => convexToJson(doc)),
      });
    }

    if (action === "insert" && request.method === "POST") {
      this.requireWritable();
      const body = await readBody(request);
      const document = decodeObject(body.document, "document");
      const result = await this.runtime.insertDocument(tableName, document);
      return jsonResponse({ ok: true, id: result.id, version: result.version });
    }

    if (action === "patch" && request.method === "POST") {
      this.requireWritable();
      const body = await readBody(request);
      const id = requireString(body.id, "id");
      const patch = decodeObject(body.patch, "patch");
      const result = await this.runtime.patchDocument(tableName, id, patch);
      return jsonResponse({ ok: true, version: result.version });
    }

    if (action === "delete" && request.method === "POST") {
      this.requireWritable();
      const body = await readBody(request);
      const id = requireString(body.id, "id");
      const result = await this.runtime.deleteDocument(tableName, id);
      return jsonResponse({ ok: true, version: result.version });
    }

    if (action === "clear" && request.method === "POST") {
      this.requireWritable();
      const result = await this.runtime.clearTable(tableName);
      return jsonResponse({ ok: true, deleted: result.deleted, version: result.version });
    }

    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  private async handleRunFunction(request: Request): Promise<Response> {
    const body = await readBody(request);
    const path = requireString(body.path, "path");
    const fn = this.runtime.registry.get(path);
    if (!fn) throw new Error(`Function "${path}" is not registered`);
    if (this.readOnly && fn.kind !== "query") {
      throw new Error("Dashboard is read-only: only queries can be run");
    }
    const args = body.args === undefined ? {} : decodeObject(body.args, "args");
    const result = await this.runtime.runDashboardFunction(path, args);
    return jsonResponse({
      ok: true,
      kind: result.kind,
      value: convexToJson(result.result),
      ...(result.version !== undefined ? { version: result.version } : {}),
    });
  }

  private handleLogs(url: URL): Response {
    const limit = Number(url.searchParams.get("limit") ?? 200);
    const kind = url.searchParams.get("kind") ?? "";
    const status = url.searchParams.get("status") ?? "";
    const search = (url.searchParams.get("search") ?? "").toLowerCase();
    let logs = this.runtime.getExecutionLogs(Number.isFinite(limit) ? limit : 200);
    if (kind) logs = logs.filter((entry) => entry.kind === kind);
    if (status) logs = logs.filter((entry) => entry.status === status);
    if (search) {
      logs = logs.filter((entry) =>
        `${entry.path} ${entry.error ?? ""}`.toLowerCase().includes(search),
      );
    }
    return jsonResponse({ ok: true, logs });
  }

  private requireWritable(): void {
    if (this.readOnly) throw new Error("Dashboard is read-only");
  }

  // --------------------------------------------------------------------------
  // 元数据
  // --------------------------------------------------------------------------

  private schemaSnapshot() {
    return {
      version: this.runtime.version,
      tables: [...this.runtime.schema.tables.values()].map((table) => ({
        name: table.name,
        number: table.number,
        validator: describeValidator(table.validator),
        indexes: [...table.indexes.values()].map((index) => ({
          name: index.name,
          fields: index.fields,
          virtual: index.virtual === true,
        })),
      })),
    };
  }

  private async analyticsSnapshot() {
    const tables = await Promise.all(
      [...this.runtime.schema.tables.values()].map(async (table) => ({
        name: table.name,
        count: await this.runtime.countDocumentsAsync(table.name),
      })),
    );
    return {
      version: this.runtime.version,
      tables,
      totalDocuments: tables.reduce((sum, table) => sum + table.count, 0),
      totalFunctions: this.runtime.registry.list().filter((fn) => !fn.isSystem).length,
      logCount: this.runtime.getExecutionLogs(500).length,
      storageFiles: this.runtime.storage.count(),
      scheduledJobs: this.runtime.scheduler.count(),
      historyEntries: await this.runtime.countHistoryAsync(),
    };
  }
}

// ----------------------------------------------------------------------------
// 请求解析与校验
// ----------------------------------------------------------------------------

async function readBody(request: Request): Promise<Record<string, unknown>> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    throw new Error("Request body must be valid JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Request body must be a JSON object");
  }
  return raw as Record<string, unknown>;
}

/**
 * 把 dashboard 输入的 JSON 转成 Convex 值。
 *
 * `jsonToConvex` 支持 `$integer` / `$bytes` 等编码；普通 JSON 也可以。
 */
function decodeObject(value: unknown, name: string): Record<string, unknown> {
  if (value === undefined) throw new Error(`Missing \`${name}\``);
  const decoded = jsonToConvex(value);
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
    throw new Error(`\`${name}\` must be an object`);
  }
  return decoded as Record<string, unknown>;
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`\`${name}\` must be a non-empty string`);
  }
  return value;
}

/** 判断请求是否来自本机（本地 dashboard 默认只对本机免认证）。 */
function isLocalHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "0.0.0.0" ||
    hostname === "::1" ||
    hostname.endsWith(".localhost")
  );
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

// ----------------------------------------------------------------------------
// Schema 展示
// ----------------------------------------------------------------------------

/** 把 Convex validator 简化成 dashboard 可读的字符串。 */
function describeValidator(validator: AnyValidator | undefined): string {
  if (!validator) return "any";
  const optional = validator.isOptional === "optional";
  let text: string;
  switch (validator.kind) {
    case "object": {
      const fields = validator.fields ?? {};
      text = `{ ${Object.entries(fields)
        .map(([name, field]) => `${name}: ${describeValidator(field)}`)
        .join(", ")} }`;
      break;
    }
    case "array":
      text = `array(${describeValidator(validator.element)})`;
      break;
    case "union":
      text = `union(${(validator.members ?? []).map(describeValidator).join(" | ")})`;
      break;
    case "record":
      text = `record(${describeValidator(validator.key)}, ${describeValidator(validator.value)})`;
      break;
    case "literal":
      text = `literal(${String((validator as { value?: unknown }).value)})`;
      break;
    case "id":
      text = `id("${validator.tableName ?? "unknown"}")`;
      break;
    default:
      text = validator.kind;
  }
  return optional ? `${text}?` : text;
}
