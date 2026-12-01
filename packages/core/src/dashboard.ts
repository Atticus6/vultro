import type { Runtime } from "./runtime.ts";
import { convexToJson, jsonToConvex, serializeError, type AnyValidator } from "./values.ts";

/**
 * ============================================================================
 * Local Dashboard
 * ============================================================================
 *
 * 一个自包含的本地开发面板，路由与 Concave 的本地 dashboard 对齐：
 *
 *   GET  /_dashboard                 -> 控制台页面
 *   GET  /_dashboard/api/session     -> 是否需要 admin key / 是否只读
 *   GET  /_dashboard/api/schema      -> 表、字段校验器、索引
 *   GET  /_dashboard/api/tables      -> 表列表 + 文档数量
 *   GET  /_dashboard/api/tables/:t   -> 分页 / 搜索文档
 *   POST /_dashboard/api/tables/:t/insert|patch|delete|clear
 *   GET  /_dashboard/api/functions   -> 函数列表
 *   POST /_dashboard/api/functions/run
 *   GET  /_dashboard/api/logs        -> 最近执行日志
 *   GET  /_dashboard/api/analytics
 *   GET  /_dashboard/api/schedules|storage|components（占位）
 *
 * 安全策略与 Concave 的思路一致：
 * - 本地开发默认不需要 token，拥有完整读写权限；
 * - 配置 `adminToken` 后，除页面本身和 `/session` 外的 API 都要求
 *   `x-vultro-admin-key` / `Authorization: Bearer <token>`；
 * - `readOnly: true` 时只允许查询和读表，写入与 mutation/action 被拒绝。
 */

export interface DashboardOptions {
  /** 是否启用 dashboard；默认 true。 */
  enabled?: boolean;
  /** 设置后，dashboard API 需要该 token。 */
  adminToken?: string;
  /** 只读模式：禁止写表、清空表、运行 mutation/action。 */
  readOnly?: boolean;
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

    // 页面本身不需要认证，未登录时由前端弹出 token 输入框。
    if (path === "/_dashboard" || path === "/_dashboard/") {
      return new Response(DASHBOARD_HTML, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }

    if (!path.startsWith("/_dashboard/api/")) {
      return jsonResponse({ error: "Not found" }, 404);
    }

    const route = path.slice("/_dashboard/api/".length);
    try {
      if (route === "session") {
        return await this.handleSession(request);
      }
      if (!this.isAuthorized(request)) {
        return jsonResponse({ ok: false, error: "Unauthorized" }, 401);
      }
      return await this.handleApi(request, route, url);
    } catch (error) {
      const serialized = serializeError(error);
      return jsonResponse(
        {
          ok: false,
          error: serialized.errorMessage,
          ...(serialized.errorData !== undefined ? { errorData: serialized.errorData } : {}),
        },
        400,
      );
    }
  }

  // --------------------------------------------------------------------------
  // 认证
  // --------------------------------------------------------------------------

  /**
   * 是否需要认证。
   *
   * 默认只允许本机访问未设 token 的 dashboard；非 localhost 请求必须
   * 配置 `adminToken`，否则 API 一律 401（页面可以打开，但没有数据权限）。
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
          functions: this.runtime.registry.list().map((fn) => ({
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
      return jsonResponse({ ok: true, ...this.analyticsSnapshot() });
    }

    if (segments[0] === "schedules" && request.method === "GET") {
      return jsonResponse({
        ok: true,
        supported: false,
        items: [],
        note: "@vultro/core 当前没有实现 ctx.scheduler；此处仅保留 dashboard 视图。",
      });
    }

    if (segments[0] === "storage" && request.method === "GET") {
      return jsonResponse({
        ok: true,
        supported: false,
        items: [],
        note: "@vultro/core 当前没有实现 ctx.storage；此处仅保留 dashboard 视图。",
      });
    }

    if (segments[0] === "components" && request.method === "GET") {
      return jsonResponse({
        ok: true,
        supported: false,
        items: [],
        note: "@vultro/core 当前没有实现组件系统。",
      });
    }

    if (segments[0] === "tables") {
      return this.handleTables(request, segments, url);
    }

    return jsonResponse({ error: `Unknown dashboard route: ${route}` }, 404);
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
        tables: [...this.runtime.schema.tables.values()].map((table) => ({
          name: table.name,
          count: this.runtime.countDocuments(table.name),
          indexes: [...table.indexes.values()].map((index) => ({
            name: index.name,
            fields: index.fields,
            virtual: index.virtual === true,
          })),
        })),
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
      const result = this.runtime.listDocuments(tableName, { limit, offset, search });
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

  private analyticsSnapshot() {
    const tables = [...this.runtime.schema.tables.values()].map((table) => ({
      name: table.name,
      count: this.runtime.countDocuments(table.name),
    }));
    return {
      version: this.runtime.version,
      tables,
      totalDocuments: tables.reduce((sum, table) => sum + table.count, 0),
      totalFunctions: this.runtime.registry.size,
      logCount: this.runtime.getExecutionLogs(500).length,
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

/**
 * 控制台页面。
 *
 * 这是刻意写成单文件、无构建依赖的 HTML：Worker 直接返回它，
 * 不增加前端构建产物体积，也不需要额外的静态资源路由。
 * 所有数据通过 `/_dashboard/api/*` 访问，和本地/远端后端解耦。
 */
const DASHBOARD_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Vultro Dashboard</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #090b0e;
      --panel: #11151a;
      --panel-2: #151a20;
      --border: #252c35;
      --text: #e9eef4;
      --muted: #8c98a5;
      --accent: #f97316;
      --accent-soft: rgba(249, 115, 22, 0.12);
      --green: #34d399;
      --red: #fb7185;
      --blue: #60a5fa;
      font-family: "Inter", "SF Pro Display", "Segoe UI", system-ui, -apple-system, sans-serif;
    }
    * { box-sizing: border-box; }
    html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text); }
    body { display: flex; min-height: 100vh; }
    button, input, textarea, select { font: inherit; }
    button { cursor: pointer; }
    code, pre, textarea { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .app { display: flex; width: 100%; min-height: 100vh; }
    .sidebar {
      width: 228px; flex: 0 0 228px; background: #0c0f13;
      border-right: 1px solid var(--border); display: flex; flex-direction: column;
      padding: 18px 14px; gap: 20px;
    }
    .brand { display: flex; align-items: center; gap: 10px; padding: 2px 8px; }
    .brand-mark {
      width: 32px; height: 32px; border-radius: 9px; display: grid; place-items: center;
      background: linear-gradient(135deg, #fb923c, #ea580c); color: #1a0c02;
      font-weight: 800; font-size: 17px;
    }
    .brand-text { display: flex; flex-direction: column; line-height: 1.25; }
    .brand-text strong { font-size: 14px; letter-spacing: -0.01em; }
    .brand-text span { font-size: 10px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.08em; }
    .nav { display: grid; gap: 3px; }
    .nav button {
      border: 0; background: transparent; color: var(--muted); text-align: left;
      padding: 9px 10px; border-radius: 8px; font-size: 13px;
    }
    .nav button:hover { color: var(--text); background: #171c22; }
    .nav button.active { color: #fdba74; background: var(--accent-soft); }
    .sidebar-footer { margin-top: auto; padding: 10px 8px; border-top: 1px solid var(--border); color: var(--muted); font-size: 11px; line-height: 1.7; }
    .sidebar-footer .dot { display: inline-block; width: 6px; height: 6px; border-radius: 50%; background: var(--green); margin-right: 6px; }
    .main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
    .topbar {
      height: 58px; border-bottom: 1px solid var(--border); background: #0b0e12;
      display: flex; align-items: center; justify-content: space-between;
      padding: 0 22px; gap: 16px;
    }
    .crumb { font-size: 13px; color: var(--muted); }
    .crumb strong { color: var(--text); font-weight: 600; }
    .top-actions { display: flex; align-items: center; gap: 8px; }
    .btn {
      border: 1px solid var(--border); background: #141920; color: var(--text);
      border-radius: 8px; padding: 7px 12px; font-size: 12.5px;
    }
    .btn:hover { border-color: #3b4552; background: #1a2028; }
    .btn-primary { border-color: #ea580c; background: linear-gradient(180deg, #fb923c, #f97316); color: #200f02; font-weight: 650; }
    .btn-primary:hover { background: #fb923c; }
    .btn-danger { color: #fecdd3; border-color: rgba(251,113,133,.4); background: rgba(251,113,133,.08); }
    .btn:disabled { opacity: .45; cursor: default; }
    .content { padding: 22px; overflow: auto; flex: 1; }
    .muted { color: var(--muted); }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .split { display: grid; grid-template-columns: 230px minmax(0, 1fr); gap: 16px; min-height: 420px; }
    .panel { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; }
    .panel-head { padding: 14px 16px; border-bottom: 1px solid var(--border); display: flex; align-items: center; justify-content: space-between; gap: 10px; }
    .panel-title { font-size: 13px; font-weight: 650; }
    .table-list { padding: 8px; display: grid; gap: 3px; align-content: start; }
    .table-item {
      display: flex; justify-content: space-between; align-items: center; gap: 8px;
      border: 0; background: transparent; color: var(--muted); text-align: left;
      border-radius: 7px; padding: 8px 10px; font-size: 12.5px;
    }
    .table-item:hover { background: #171c22; color: var(--text); }
    .table-item.active { background: var(--accent-soft); color: #fdba74; }
    .count { color: var(--muted); font-size: 11px; font-variant-numeric: tabular-nums; }
    .table-main { min-width: 0; display: flex; flex-direction: column; }
    .toolbar { display: flex; align-items: center; gap: 8px; padding: 12px; border-bottom: 1px solid var(--border); flex-wrap: wrap; }
    .toolbar input[type=text] { flex: 1; min-width: 160px; background: #0b0f14; border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; color: var(--text); outline: none; }
    .toolbar input[type=text]:focus { border-color: var(--accent); }
    .table-wrap { overflow: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #1c222a; vertical-align: top; }
    th { color: var(--muted); font-weight: 600; background: #0d1116; position: sticky; top: 0; z-index: 1; }
    td { max-width: 320px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    tr:hover td { background: #12171d; }
    .cell-id { color: #7dd3fc; cursor: pointer; }
    .empty { padding: 50px 20px; text-align: center; color: var(--muted); font-size: 13px; }
    .pager { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 12px; color: var(--muted); font-size: 11.5px; border-top: 1px solid var(--border); }
    .badge { display: inline-block; padding: 2px 6px; border-radius: 4px; font-size: 10px; line-height: 1.4; font-weight: 600; }
    .badge-query { background: rgba(96,165,250,.14); color: #93c5fd; }
    .badge-mutation { background: rgba(52,211,153,.12); color: #6ee7b7; }
    .badge-action { background: rgba(249,115,22,.14); color: #fdba74; }
    .badge-dashboard { background: rgba(167,139,250,.14); color: #c4b5fd; }
    .badge-success { background: rgba(52,211,153,.12); color: #6ee7b7; }
    .badge-error { background: rgba(251,113,133,.12); color: #fecdd3; }
    .fn-layout { display: grid; grid-template-columns: 260px minmax(0, 1fr); gap: 16px; }
    .fn-list { padding: 8px; display: grid; gap: 3px; align-content: start; max-height: 70vh; overflow: auto; }
    .fn-item { border: 0; background: transparent; color: var(--muted); text-align: left; border-radius: 7px; padding: 8px 10px; font-size: 12px; display: flex; align-items: center; gap: 8px; }
    .fn-item:hover { background: #171c22; color: var(--text); }
    .fn-item.active { background: var(--accent-soft); color: #fdba74; }
    .fn-body { padding: 16px; display: grid; gap: 12px; }
    .label { font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: .06em; }
    textarea { width: 100%; min-height: 150px; resize: vertical; background: #0b0f14; border: 1px solid var(--border); border-radius: 8px; color: var(--text); padding: 10px 12px; outline: none; font-size: 12px; line-height: 1.6; }
    textarea:focus { border-color: var(--accent); }
    .result { background: #0b0f14; border: 1px solid var(--border); border-radius: 8px; padding: 12px; min-height: 60px; max-height: 380px; overflow: auto; font-size: 12px; white-space: pre-wrap; color: #bfe3d0; }
    .error-box { background: rgba(251,113,133,.08); border: 1px solid rgba(251,113,133,.3); color: #fecdd3; border-radius: 8px; padding: 10px 12px; font-size: 12px; white-space: pre-wrap; }
    .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; }
    .stat { padding: 16px; background: var(--panel); border: 1px solid var(--border); border-radius: 12px; }
    .stat .value { font-size: 26px; font-weight: 700; letter-spacing: -0.03em; margin-top: 4px; }
    .stat .caption { color: var(--muted); font-size: 11.5px; }
    .schema-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; }
    .schema-card { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px; }
    .schema-card h3 { margin: 0 0 4px; font-size: 14px; }
    .field { display: flex; justify-content: space-between; gap: 8px; padding: 5px 0; border-bottom: 1px solid #1c222a; font-size: 11.5px; }
    .field:last-child { border-bottom: 0; }
    .field code { color: #fdba74; }
    .log-row { display: grid; grid-template-columns: 82px 70px minmax(0, 1fr) 60px 60px; gap: 8px; align-items: center; padding: 7px 10px; border-bottom: 1px solid #1c222a; font-size: 11.5px; }
    .log-path { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .log-time { color: var(--muted); font-variant-numeric: tabular-nums; }
    .log-error { grid-column: 1 / -1; color: #fecdd3; padding: 2px 10px 8px; font-size: 11px; }
    .notice { padding: 14px 16px; border: 1px dashed var(--border); border-radius: 10px; color: var(--muted); font-size: 12.5px; line-height: 1.7; }
    .modal { position: fixed; inset: 0; background: rgba(0,0,0,.55); display: flex; align-items: center; justify-content: center; padding: 24px; z-index: 20; }
    .modal.hidden { display: none; }
    .modal-card { width: min(720px, 100%); max-height: 86vh; background: var(--panel); border: 1px solid #3a4350; border-radius: 14px; box-shadow: 0 30px 90px rgba(0,0,0,.6); display: flex; flex-direction: column; }
    .modal-head { padding: 14px 16px; border-bottom: 1px solid var(--border); display: flex; justify-content: space-between; align-items: center; }
    .modal-body { padding: 16px; overflow: auto; }
    .modal-actions { padding: 12px 16px; border-top: 1px solid var(--border); display: flex; justify-content: flex-end; gap: 8px; }
    .login { position: fixed; inset: 0; background: rgba(4,6,9,.85); z-index: 30; display: flex; align-items: center; justify-content: center; padding: 24px; }
    .login.hidden { display: none; }
    .login-card { width: min(380px, 100%); background: var(--panel); border: 1px solid #3a4350; border-radius: 14px; padding: 22px; box-shadow: 0 30px 90px rgba(0,0,0,.6); }
    .login-card h1 { margin: 0 0 6px; font-size: 20px; }
    .login-card p { color: var(--muted); font-size: 12.5px; line-height: 1.6; margin: 0 0 16px; }
    .login-card input { width: 100%; background: #0b0f14; border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; color: var(--text); outline: none; margin-bottom: 10px; }
    .login-card input:focus { border-color: var(--accent); }
    .readonly { color: #fdba74; border: 1px solid rgba(249,115,22,.3); background: var(--accent-soft); border-radius: 999px; padding: 3px 8px; font-size: 10px; }
    @media (max-width: 760px) {
      .sidebar { width: 170px; flex-basis: 170px; }
      .split, .fn-layout { grid-template-columns: 1fr; }
      .table-list, .fn-list { max-height: 180px; overflow: auto; }
      .content { padding: 14px; }
    }
  </style>
</head>
<body>
  <div class="app">
    <aside class="sidebar">
      <div class="brand">
        <div class="brand-mark">V</div>
        <div class="brand-text"><strong>Vultro</strong><span>Dashboard</span></div>
      </div>
      <nav class="nav" id="nav">
        <button data-tab="tables">表</button>
        <button data-tab="functions">函数</button>
        <button data-tab="schema">Schema</button>
        <button data-tab="logs">日志</button>
        <button data-tab="analytics">分析</button>
        <button data-tab="schedules">计划任务</button>
        <button data-tab="storage">存储</button>
        <button data-tab="components">组件</button>
      </nav>
      <div class="sidebar-footer" id="sidebar-footer">
        <div><span class="dot"></span><span id="conn-state">连接中…</span></div>
        <div id="version-line">version -</div>
      </div>
    </aside>
    <main class="main">
      <div class="topbar">
        <div class="crumb" id="crumb"><strong>表</strong> <span>· 浏览数据库文档</span></div>
        <div class="top-actions">
          <span id="readonly-badge"></span>
          <button class="btn" data-action="refresh">刷新</button>
          <button class="btn" data-action="logout" id="logout-btn" style="display:none">退出</button>
        </div>
      </div>
      <div class="content" id="content"></div>
    </main>
  </div>

  <div class="modal hidden" id="modal">
    <div class="modal-card">
      <div class="modal-head">
        <strong id="modal-title">编辑文档</strong>
        <button class="btn" data-action="close-modal">关闭</button>
      </div>
      <div class="modal-body">
        <div class="label" style="margin-bottom:6px">JSON</div>
        <textarea id="modal-json" spellcheck="false"></textarea>
        <div id="modal-error" class="error-box" style="display:none;margin-top:10px"></div>
      </div>
      <div class="modal-actions">
        <button class="btn btn-danger" id="modal-delete" data-action="delete-row">删除</button>
        <button class="btn" data-action="close-modal">取消</button>
        <button class="btn btn-primary" data-action="save-row">保存</button>
      </div>
    </div>
  </div>

  <div class="login hidden" id="login">
    <div class="login-card">
      <h1>需要 Admin Key</h1>
      <p>该 dashboard 配置了访问令牌。输入服务端设置的 <code>VULTRO_ADMIN_TOKEN</code> 后即可继续。</p>
      <form id="login-form">
        <input id="login-key" type="password" placeholder="Admin key" autocomplete="off" />
        <button class="btn btn-primary" style="width:100%" type="submit">进入 Dashboard</button>
      </form>
      <div id="login-error" class="error-box" style="display:none;margin-top:10px"></div>
    </div>
  </div>

  <script>
    (function () {
      "use strict";

      var state = {
        tab: "tables",
        tables: [],
        schema: [],
        functions: [],
        analytics: null,
        logs: [],
        currentTable: null,
        docs: [],
        total: 0,
        offset: 0,
        limit: 50,
        search: "",
        selectedFunction: null,
        functionArgs: "{}",
        functionResult: "",
        functionError: "",
        editing: null,
        adminKey: sessionStorage.getItem("vultro_dashboard_key") || "",
        authRequired: false,
        readOnly: false,
        version: 0
      };

      var content = document.getElementById("content");
      var modal = document.getElementById("modal");
      var modalJson = document.getElementById("modal-json");
      var modalTitle = document.getElementById("modal-title");
      var modalError = document.getElementById("modal-error");
      var login = document.getElementById("login");
      var loginError = document.getElementById("login-error");
      var nav = document.getElementById("nav");

      function esc(value) {
        return String(value == null ? "" : value).replace(/[&<>"']/g, function (char) {
          return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char];
        });
      }

      function pretty(value) {
        try { return JSON.stringify(value, null, 2); } catch (error) { return String(value); }
      }

      function time(ts) {
        try { return new Date(ts).toLocaleTimeString(); } catch (error) { return String(ts); }
      }

      function badge(kind) {
        return '<span class="badge badge-' + esc(kind) + '">' + esc(kind) + "</span>";
      }

      function api(path, options) {
        options = options || {};
        var headers = { "content-type": "application/json" };
        if (state.adminKey) headers["x-vultro-admin-key"] = state.adminKey;
        options.headers = Object.assign(headers, options.headers || {});
        return fetch("/_dashboard/api/" + path, options).then(function (response) {
          return response.text().then(function (text) {
            var data = {};
            try { data = text ? JSON.parse(text) : {}; } catch (error) { data = { error: text }; }
            if (response.status === 401) {
              showLogin();
              throw new Error("Unauthorized");
            }
            if (!response.ok || data.ok === false) {
              throw new Error(data.error || data.errorMessage || response.statusText);
            }
            return data;
          });
        });
      }

      function showLogin() {
        login.classList.remove("hidden");
      }

      function hideLogin() {
        login.classList.add("hidden");
      }

      async function boot() {
        var session = await fetch("/_dashboard/api/session", { headers: { "accept": "application/json" } })
          .then(function (response) { return response.json(); });
        state.authRequired = !!session.authRequired;
        state.readOnly = !!session.readOnly;
        state.version = session.version || 0;
        if (state.authRequired && !state.adminKey) {
          showLogin();
          return;
        }
        hideLogin();
        document.getElementById("logout-btn").style.display = state.authRequired ? "" : "none";
        document.getElementById("readonly-badge").innerHTML = state.readOnly
          ? '<span class="readonly">read-only</span>'
          : "";
        document.getElementById("version-line").textContent = "version " + state.version;
        document.getElementById("conn-state").textContent = "已连接";
        await loadMetadata();
        if (state.tab === "tables" && state.tables.length > 0 && !state.currentTable) {
          state.currentTable = state.tables[0].name;
          await loadTable(state.currentTable);
        }
        render();
      }

      async function loadMetadata() {
        var results = await Promise.all([
          api("tables"),
          api("schema"),
          api("functions"),
          api("analytics")
        ]);
        state.tables = results[0].tables || [];
        state.schema = results[1].tables || [];
        state.functions = results[2].functions || [];
        state.analytics = results[3];
      }

      async function loadTable(name) {
        state.currentTable = name;
        var params = "limit=" + state.limit + "&offset=" + state.offset + "&search=" + encodeURIComponent(state.search);
        var data = await api("tables/" + encodeURIComponent(name) + "?" + params);
        state.docs = data.documents || [];
        state.total = data.total || 0;
        state.offset = data.offset || 0;
        state.limit = data.limit || state.limit;
      }

      function setCrumb(html) {
        document.getElementById("crumb").innerHTML = html;
      }

      function render() {
        var buttons = nav.querySelectorAll("button[data-tab]");
        buttons.forEach(function (button) {
          button.classList.toggle("active", button.getAttribute("data-tab") === state.tab);
        });
        if (state.tab === "tables") return renderTables();
        if (state.tab === "functions") return renderFunctions();
        if (state.tab === "schema") return renderSchema();
        if (state.tab === "logs") return renderLogs();
        if (state.tab === "analytics") return renderAnalytics();
        if (state.tab === "schedules") return renderPlaceholder("计划任务", "当前运行时没有实现 ctx.scheduler，计划任务视图为空。");
        if (state.tab === "storage") return renderPlaceholder("存储", "当前运行时没有实现 ctx.storage，文件存储视图为空。");
        if (state.tab === "components") return renderPlaceholder("组件", "当前运行时没有实现组件系统，组件视图为空。");
      }

      function renderTables() {
        setCrumb('<strong>表</strong> <span>· 浏览和编辑数据库文档</span>');
        var list = state.tables.map(function (table) {
          return '<button class="table-item' + (state.currentTable === table.name ? " active" : "") + '" data-action="select-table" data-table="' + esc(table.name) + '">' +
            "<span>" + esc(table.name) + "</span><span class='count'>" + table.count + "</span></button>";
        }).join("");

        var body;
        if (!state.currentTable) {
          body = '<div class="empty">选择左侧的一张表开始浏览。</div>';
        } else if (state.docs.length === 0) {
          body = '<div class="empty">没有匹配的文档。' + (state.search ? "试试清空搜索。" : "") + "</div>";
        } else {
          var keys = ["_id", "_creationTime"];
          state.docs.forEach(function (doc) {
            Object.keys(doc).forEach(function (key) { if (keys.indexOf(key) === -1) keys.push(key); });
          });
          var head = keys.map(function (key) { return "<th>" + esc(key) + "</th>"; }).join("");
          var rows = state.docs.map(function (doc) {
            return "<tr>" + keys.map(function (key) {
              var value = doc[key];
              if (key === "_id") {
                return '<td class="cell-id" data-action="edit-row" data-id="' + esc(doc._id) + '" title="' + esc(doc._id) + '">' + esc(String(doc._id).slice(0, 12)) + "…</td>";
              }
              var text = typeof value === "string" ? value : JSON.stringify(value);
              return '<td title="' + esc(text) + '">' + esc(text) + "</td>";
            }).join("") + "</tr>";
          }).join("");
          body = '<div class="table-wrap"><table><thead><tr>' + head + "</tr></thead><tbody>" + rows + "</tbody></table></div>";
        }

        var start = state.total === 0 ? 0 : state.offset + 1;
        var end = Math.min(state.offset + state.docs.length, state.total);
        var pager = '<div class="pager"><span>' + start + "–" + end + " / " + state.total + "</span>" +
          '<span><button class="btn" data-action="prev-page"' + (state.offset <= 0 ? " disabled" : "") + '>上一页</button> ' +
          '<button class="btn" data-action="next-page"' + (state.offset + state.limit >= state.total ? " disabled" : "") + '>下一页</button></span></div>';

        content.innerHTML =
          '<div class="split">' +
            '<div class="panel"><div class="panel-head"><span class="panel-title">表</span><span class="count">' + state.tables.length + '</span></div><div class="table-list">' + list + "</div></div>" +
            '<div class="panel table-main">' +
              '<div class="toolbar">' +
                '<form id="table-search" style="display:flex;gap:8px;flex:1">' +
                  '<input id="table-search-input" type="text" placeholder="搜索所有字段…" value="' + esc(state.search) + '" />' +
                  '<button class="btn" type="submit">搜索</button>' +
                "</form>" +
                '<button class="btn" data-action="insert-row"' + (state.readOnly ? " disabled" : "") + '>新增</button>' +
                '<button class="btn btn-danger" data-action="clear-table"' + (state.readOnly ? " disabled" : "") + '>清空表</button>' +
              "</div>" + body + pager +
            "</div>" +
          "</div>";
        bindTableForm();
      }

      function bindTableForm() {
        var form = document.getElementById("table-search");
        if (!form) return;
        form.addEventListener("submit", function (event) {
          event.preventDefault();
          state.search = document.getElementById("table-search-input").value;
          state.offset = 0;
          loadTable(state.currentTable).then(render).catch(showError);
        });
      }

      function renderFunctions() {
        setCrumb('<strong>函数</strong> <span>· 运行 query / mutation / action</span>');
        var list = state.functions.map(function (fn) {
          return '<button class="fn-item' + (state.selectedFunction === fn.path ? " active" : "") + '" data-action="select-function" data-path="' + esc(fn.path) + '">' +
            badge(fn.kind) + '<span class="mono" style="overflow:hidden;text-overflow:ellipsis">' + esc(fn.path) + "</span></button>";
        }).join("");
        if (state.functions.length === 0) list = '<div class="empty">没有注册函数。</div>';

        var selected = state.functions.filter(function (fn) { return fn.path === state.selectedFunction; })[0];
        var body;
        if (!selected) {
          body = '<div class="empty">从左侧选择一个函数开始运行。</div>';
        } else {
          var disabled = state.readOnly && selected.kind !== "query";
          body = '<div class="fn-body">' +
            "<div><div class='label'>函数</div><div class='mono' style='margin-top:5px'>" + esc(selected.path) + " " + badge(selected.kind) + " <span class='muted'>" + (selected.public ? "public" : "internal") + "</span></div></div>" +
            "<div><div class='label' style='margin-bottom:6px'>参数 JSON</div><textarea id='function-args' spellcheck='false'>" + esc(state.functionArgs) + "</textarea></div>" +
            '<div style="display:flex;gap:8px;align-items:center"><button class="btn btn-primary" data-action="run-function"' + (disabled ? " disabled" : "") + ">运行</button>" +
            (selected.kind === "mutation" || selected.kind === "action" ? '<span class="muted">会真实修改数据库</span>' : "") + "</div>" +
            (state.functionError ? '<div class="error-box">' + esc(state.functionError) + "</div>" : "") +
            (state.functionResult ? '<div><div class="label" style="margin-bottom:6px">结果</div><pre class="result">' + esc(state.functionResult) + "</pre></div>" : "") +
            "</div>";
        }

        content.innerHTML = '<div class="fn-layout">' +
          '<div class="panel"><div class="panel-head"><span class="panel-title">函数</span><span class="count">' + state.functions.length + '</span></div><div class="fn-list">' + list + "</div></div>" +
          '<div class="panel">' + body + "</div>" +
          "</div>";

        var args = document.getElementById("function-args");
        if (args) args.addEventListener("input", function () { state.functionArgs = args.value; });
      }

      function renderSchema() {
        setCrumb('<strong>Schema</strong> <span>· 表、字段校验器与索引</span>');
        var cards = state.schema.map(function (table) {
          var fields = String(table.validator || "any")
            .replace(/^\\{ /, "").replace(/ \\}$/, "")
            .split(", ")
            .filter(Boolean)
            .map(function (field) {
              var idx = field.indexOf(":");
              if (idx === -1) return "<div class='field'><code>" + esc(field) + "</code></div>";
              return "<div class='field'><code>" + esc(field.slice(0, idx)) + "</code><span class='muted'>" + esc(field.slice(idx + 1)) + "</span></div>";
            }).join("");
          var indexes = (table.indexes || []).map(function (index) {
            return "<div class='field'><span>" + esc(index.name) + "</span><span class='muted mono'>" + esc((index.fields || []).join(", ")) + (index.virtual ? " · virtual" : "") + "</span></div>";
          }).join("");
          return '<div class="schema-card"><h3>' + esc(table.name) + '</h3><div class="muted mono" style="font-size:11px;margin-bottom:10px">table #' + table.number + "</div>" +
            '<div class="label" style="margin-bottom:4px">Fields</div>' + fields +
            '<div class="label" style="margin:10px 0 4px">Indexes</div>' + (indexes || '<div class="muted" style="font-size:11.5px">无索引</div>') +
            "</div>";
        }).join("");
        content.innerHTML = '<div class="schema-grid">' + cards + "</div>";
      }

      async function renderLogs() {
        setCrumb('<strong>日志</strong> <span>· 最近的函数执行记录</span>');
        try {
          var data = await api("logs?limit=200");
          state.logs = data.logs || [];
        } catch (error) {
          content.innerHTML = '<div class="error-box">' + esc(error.message) + "</div>";
          return;
        }
        var rows = state.logs.map(function (log) {
          return '<div class="log-row">' +
            '<span class="log-time">' + esc(time(log.at)) + "</span>" +
            badge(log.kind) +
            '<span class="log-path mono">' + esc(log.path) + "</span>" +
            '<span class="badge badge-' + (log.status === "success" ? "success" : "error") + '">' + esc(log.status) + "</span>" +
            '<span class="muted">' + log.durationMs + "ms</span>" +
            (log.error ? '<div class="log-error">' + esc(log.error) + "</div>" : "") +
            "</div>";
        }).join("");
        content.innerHTML = '<div class="panel"><div class="panel-head"><span class="panel-title">执行日志</span>' +
          '<button class="btn btn-danger" data-action="clear-logs"' + (state.readOnly ? " disabled" : "") + ">清空</button></div>" +
          '<div class="notice" style="margin:12px;padding:10px 12px">保留当前 Durable Object 实例最近 500 条执行元数据；用户函数的 console 输出在 Worker 日志中。</div>' +
          (rows || '<div class="empty">还没有执行记录。</div>') + "</div>";
      }

      function renderAnalytics() {
        setCrumb('<strong>分析</strong> <span>· 文档与执行概览</span>');
        var analytics = state.analytics || { tables: [], totalDocuments: 0, totalFunctions: 0, logCount: 0 };
        var cards =
          stat(analytics.totalDocuments, "文档总数") +
          stat(analytics.tables.length, "表数量") +
          stat(analytics.totalFunctions, "函数数量") +
          stat(analytics.logCount, "最近日志");
        var rows = analytics.tables.map(function (table) {
          return '<div class="field"><span class="mono">' + esc(table.name) + '</span><span class="muted">' + table.count + " 条</span></div>";
        }).join("");
        content.innerHTML = '<div class="cards">' + cards + "</div>" +
          '<div class="panel" style="margin-top:14px"><div class="panel-head"><span class="panel-title">表数据量</span></div><div style="padding:8px 14px">' + rows + "</div></div>";
      }

      function stat(value, caption) {
        return '<div class="stat"><div class="caption">' + esc(caption) + '</div><div class="value">' + esc(value) + "</div></div>";
      }

      function renderPlaceholder(title, text) {
        setCrumb("<strong>" + esc(title) + "</strong>");
        content.innerHTML = '<div class="notice">' + esc(text) + "</div>";
      }

      // ----------------------------------------------------------------------
      // 文档编辑
      // ----------------------------------------------------------------------

      function stripSystem(doc) {
        var out = {};
        Object.keys(doc || {}).forEach(function (key) {
          if (key !== "_id" && key !== "_creationTime") out[key] = doc[key];
        });
        return out;
      }

      function openEditor(doc) {
        state.editing = doc ? { mode: "edit", doc: doc } : { mode: "insert", doc: {} };
        modalTitle.textContent = doc ? "编辑文档" : "新增文档";
        modalJson.value = pretty(doc ? doc : {});
        modalError.style.display = "none";
        document.getElementById("modal-delete").style.display =
          doc && !state.readOnly ? "" : "none";
        document.querySelector('button[data-action="save-row"]').disabled = state.readOnly;
        modal.classList.remove("hidden");
      }

      function closeEditor() {
        modal.classList.add("hidden");
        state.editing = null;
      }

      async function saveEditor() {
        var parsed;
        try { parsed = JSON.parse(modalJson.value); } catch (error) {
          modalError.textContent = "JSON 解析失败：" + error.message;
          modalError.style.display = "";
          return;
        }
        try {
          if (state.editing.mode === "insert") {
            await api("tables/" + encodeURIComponent(state.currentTable) + "/insert", {
              method: "POST",
              body: JSON.stringify({ document: stripSystem(parsed) })
            });
          } else {
            await api("tables/" + encodeURIComponent(state.currentTable) + "/patch", {
              method: "POST",
              body: JSON.stringify({ id: state.editing.doc._id, patch: stripSystem(parsed) })
            });
          }
          closeEditor();
          await loadMetadata();
          await loadTable(state.currentTable);
          render();
        } catch (error) {
          modalError.textContent = error.message;
          modalError.style.display = "";
        }
      }

      async function deleteEditor() {
        if (!state.editing || state.editing.mode !== "edit") return;
        if (!confirm("确定删除这条文档？此操作不可撤销。")) return;
        try {
          await api("tables/" + encodeURIComponent(state.currentTable) + "/delete", {
            method: "POST",
            body: JSON.stringify({ id: state.editing.doc._id })
          });
          closeEditor();
          await loadMetadata();
          await loadTable(state.currentTable);
          render();
        } catch (error) {
          modalError.textContent = error.message;
          modalError.style.display = "";
        }
      }

      async function clearTable() {
        if (!state.currentTable) return;
        if (!confirm("清空表 " + state.currentTable + " 的所有文档？")) return;
        try {
          await api("tables/" + encodeURIComponent(state.currentTable) + "/clear", { method: "POST", body: "{}" });
          await loadMetadata();
          await loadTable(state.currentTable);
          render();
        } catch (error) {
          alert(error.message);
        }
      }

      // ----------------------------------------------------------------------
      // 事件
      // ----------------------------------------------------------------------

      document.addEventListener("click", function (event) {
        var target = event.target.closest("[data-action]");
        if (!target) return;
        var action = target.getAttribute("data-action");
        if (action === "refresh") {
          void (async function () {
            await loadMetadata();
            if (state.tab === "tables" && state.currentTable) await loadTable(state.currentTable);
            render();
          })();
          return;
        }
        if (action === "logout") {
          state.adminKey = "";
          sessionStorage.removeItem("vultro_dashboard_key");
          location.reload();
          return;
        }
        if (action === "select-table") {
          state.offset = 0;
          state.search = "";
          void loadTable(target.getAttribute("data-table")).then(render).catch(showError);
          return;
        }
        if (action === "insert-row") { openEditor(null); return; }
        if (action === "edit-row") {
          var id = target.getAttribute("data-id");
          var doc = state.docs.filter(function (item) { return item._id === id; })[0];
          if (doc) openEditor(doc);
          return;
        }
        if (action === "clear-table") { void clearTable(); return; }
        if (action === "prev-page") { state.offset = Math.max(0, state.offset - state.limit); void loadTable(state.currentTable).then(render).catch(showError); return; }
        if (action === "next-page") { state.offset += state.limit; void loadTable(state.currentTable).then(render).catch(showError); return; }
        if (action === "select-function") {
          state.selectedFunction = target.getAttribute("data-path");
          state.functionArgs = "{}";
          state.functionResult = "";
          state.functionError = "";
          render();
          return;
        }
        if (action === "run-function") { void runFunction(); return; }
        if (action === "close-modal") { closeEditor(); return; }
        if (action === "save-row") { void saveEditor(); return; }
        if (action === "delete-row") { void deleteEditor(); return; }
        if (action === "clear-logs") { void clearLogs(); return; }
      });

      async function runFunction() {
        if (!state.selectedFunction) return;
        var args;
        try { args = JSON.parse(state.functionArgs || "{}"); } catch (error) {
          state.functionError = "JSON 解析失败：" + error.message;
          renderFunctions();
          return;
        }
        state.functionError = "";
        state.functionResult = "";
        renderFunctions();
        try {
          var data = await api("functions/run", {
            method: "POST",
            body: JSON.stringify({ path: state.selectedFunction, args: args })
          });
          state.functionResult = pretty({
            kind: data.kind,
            value: data.value,
            ...(data.version !== undefined ? { version: data.version } : {})
          });
        } catch (error) {
          state.functionError = error.message;
        }
        renderFunctions();
      }

      async function clearLogs() {
        if (!confirm("清空 dashboard 的执行日志？")) return;
        try {
          await api("logs/clear", { method: "POST", body: "{}" });
          renderLogs();
        } catch (error) {
          alert(error.message);
        }
      }

      function showError(error) {
        content.innerHTML = '<div class="error-box">' + esc(error.message || error) + "</div>";
      }

      nav.addEventListener("click", function (event) {
        var button = event.target.closest("button[data-tab]");
        if (!button) return;
        state.tab = button.getAttribute("data-tab");
        render();
      });

      document.getElementById("login-form").addEventListener("submit", function (event) {
        event.preventDefault();
        var key = document.getElementById("login-key").value;
        fetch("/_dashboard/api/session", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ adminKey: key })
        }).then(function (response) {
          return response.json().then(function (data) {
            if (!response.ok || data.ok === false) throw new Error(data.error || "登录失败");
            state.adminKey = key;
            sessionStorage.setItem("vultro_dashboard_key", key);
            loginError.style.display = "none";
            boot().catch(function (error) { showError(error); });
          });
        }).catch(function (error) {
          loginError.textContent = error.message;
          loginError.style.display = "";
        });
      });

      boot().catch(function (error) {
        content.innerHTML = '<div class="error-box">Dashboard 加载失败：' + esc(error.message || error) + "</div>";
      });
    })();
  </script>
</body>
</html>`;
