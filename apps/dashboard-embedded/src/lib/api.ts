/**
 * ============================================================================
 * Dashboard API 客户端
 * ============================================================================
 *
 * 这个模块只负责「怎么和 deployment 说话」，不依赖 React：
 *
 * - 所有请求都发往 `<deploymentUrl>/_dashboard/api/*`；
 * - admin key 通过 `x-vultro-admin-key` 头发送，不写进 URL，避免出现在
 *   浏览器历史、Referer 和访问日志里；
 * - 跨域调用依赖 `@vultro/core` 返回的 CORS 头；
 * - 错误统一转换成 `DashboardApiError`，页面只负责展示 message / status。
 *
 * 这样后续做测试时可以直接用假的 `fetch` 驱动整个客户端。
 */

/** 表索引摘要，和 `/_dashboard/api/tables` 返回结构一致。 */
export interface IndexInfo {
  name: string;
  fields: string[];
  virtual: boolean;
}

/** 表列表里的单张表。 */
export interface TableInfo {
  name: string;
  count: number;
  indexes: IndexInfo[];
}

/** `/session` 的返回：是否需要 key、是否只读、当前版本号。 */
export interface SessionInfo {
  ok: boolean;
  authRequired: boolean;
  readOnly: boolean;
  version: number;
}

/** `/schema` 里的表结构描述。 */
export interface SchemaTable {
  name: string;
  number: number;
  validator: string;
  indexes: IndexInfo[];
}

export interface SchemaResponse {
  ok: boolean;
  version: number;
  tables: SchemaTable[];
}

export interface TablesResponse {
  ok: boolean;
  tables: TableInfo[];
  totalTables: number;
}

export interface DocumentsResponse {
  ok: boolean;
  table: string;
  total: number;
  limit: number;
  offset: number;
  documents: Record<string, unknown>[];
}

export type DashboardFunctionKind = "query" | "mutation" | "action";

export interface DashboardFunction {
  path: string;
  module: string;
  exportName: string;
  kind: DashboardFunctionKind;
  public: boolean;
}

export interface FunctionsResponse {
  ok: boolean;
  functions: DashboardFunction[];
}

export interface RunFunctionResponse {
  ok: boolean;
  kind: string;
  value: unknown;
  version?: number;
}

/** 函数内部 console.* 产生的结构化日志行。 */
export interface StructuredLogLine {
  messages: string[];
  level: "LOG" | "DEBUG" | "INFO" | "WARN" | "ERROR";
  timestamp: number;
  isTruncated: boolean;
}

export interface ExecutionLogEntry {
  id: number;
  at: number;
  path: string;
  kind: "query" | "mutation" | "action" | "dashboard";
  status: "success" | "error";
  durationMs: number;
  version?: number;
  error?: string;
  logLines?: StructuredLogLine[];
  usageStats?: {
    databaseReadDocuments?: number;
    databaseWriteDocuments?: number;
    databaseReadBytes?: number;
    databaseWriteBytes?: number;
    networkEgressBytes?: number;
  };
}

/** 自托管 project 元数据。 */
export interface ProjectSettings {
  name: string;
  projectName: string;
  teamName: string;
  deploymentUrl: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CustomDomain {
  domain: string;
  status: "pending" | "active" | "error";
  createdAt: number;
  verifiedAt?: number;
  target: string;
  verificationToken: string;
  lastCheckedAt?: number;
  error?: string;
}

export interface CloudflareDomainConfig {
  configured: boolean;
  accountId: string | null;
  zoneId: string | null;
  workerName: string | null;
  apiTokenEnv: string;
}

export interface DomainVerificationResult {
  ok: boolean;
  domain: CustomDomain;
  required?: {
    apiTokenEnv: string;
    dns: { type: "TXT"; name: string; value: string };
    target: string;
  };
  error?: string;
}

export interface ProjectUsageResponse {
  ok: boolean;
  project: ProjectSettings;
  usage: UsageResponse["totals"];
  current: Record<string, { usage: { current_day: number; current_month: number } }>;
  limits: Array<{
    id: string;
    metric: string;
    window: "day" | "month";
    limitType: "warning" | "disable";
    limit: number;
    enabled: boolean;
  }>;
  disabled: { metric: string } | null;
}

export interface DomainsResponse {
  ok: boolean;
  domains: CustomDomain[];
}

/** 存储后端状态：DO SQLite 永远可用，R2 / D1 取决于 Worker 绑定。 */
export interface BackendStatus {
  ok: boolean;
  sql: { kind: string; configured: boolean };
  r2: { configured: boolean };
  d1: {
    configured: boolean;
    summary: {
      id: string;
      version: number;
      updatedAt: number;
      size: number;
    } | null;
  };
}

/** `/usage` 的汇总结构；与时序无关，直接反映最近 500 条执行日志。 */
export interface UsageResponse {
  ok: boolean;
  totals: {
    invocations: number;
    errors: number;
    totalDurationMs: number;
    averageDurationMs: number;
    logLines: number;
    databaseReadDocuments: number;
    databaseWriteDocuments: number;
    databaseReadBytes: number;
    databaseWriteBytes: number;
    networkEgressBytes: number;
  };
  functions: Array<{
    path: string;
    component: string | null;
    invocations: number;
    errors: number;
    totalDurationMs: number;
    averageDurationMs: number;
    logLines: number;
  }>;
}

export interface LogsResponse {
  ok: boolean;
  logs: ExecutionLogEntry[];
}

export interface AnalyticsResponse {
  ok: boolean;
  version: number;
  tables: { name: string; count: number }[];
  totalDocuments: number;
  totalFunctions: number;
  logCount: number;
  storageFiles: number;
  scheduledJobs: number;
  historyEntries: number;
}

export interface HistoryEntry {
  seq: number;
  commitTs: number;
  tableNumber: number;
  tableName: string;
  docId: string;
  op: "insert" | "update" | "delete";
  before: unknown;
  after: unknown;
}

export interface SnapshotSummary {
  id: string;
  label: string;
  createdAt: number;
  deploymentVersion: number;
  documentCount: number;
  fileCount: number;
  size: number;
}

export interface SnapshotRestoreResult {
  tables: number;
  documents: number;
  components: number;
  files: number;
  version: number;
}

export interface HistoryResponse {
  ok: boolean;
  entries: HistoryEntry[];
  total: number;
  limit: number;
  offset: number;
}

/** 文件存储里的一个文件。 */
export interface StorageFile {
  _id: string;
  _creationTime: number;
  contentType?: string;
  sha256: string;
  size: number;
  url: string;
}

export interface StorageListResponse {
  ok: boolean;
  files: StorageFile[];
  total: number;
  limit: number;
  offset: number;
}

export type ScheduledJobKind = "mutation" | "action";
export type ScheduledJobState =
  | "pending"
  | "running"
  | "success"
  | "error"
  | "cancelled";

export interface ScheduledJob {
  id: string;
  path: string;
  args: Record<string, unknown>;
  kind: ScheduledJobKind;
  runAt: number;
  state: ScheduledJobState;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  error?: string;
  attempts: number;
  /** 计划任务所属组件；app 任务没有该字段。 */
  component?: string;
}

export interface CronJob {
  name: string;
  path: string;
  args: Record<string, unknown>;
  schedule: Record<string, unknown>;
  nextRun: number;
  lastRun?: number;
  lastError?: string;
}

export interface ScheduledJobsResponse {
  ok: boolean;
  jobs: ScheduledJob[];
  total: number;
  limit: number;
  offset: number;
  crons: CronJob[];
}

export interface LogFilters {
  kind?: string;
  status?: string;
  search?: string;
  limit?: number;
}

export interface DocumentsQuery {
  limit?: number;
  offset?: number;
  search?: string;
}

/** 请求失败时抛出的错误；页面可以按 `status` 区分 401 / 4xx / 5xx。 */
export class DashboardApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly payload?: unknown,
  ) {
    super(message);
    this.name = "DashboardApiError";
  }
}

export interface DashboardClientOptions {
  /** deployment 的 origin，例如 `http://localhost:8787`。 */
  deploymentUrl: string;
  /** 可选 admin key；本地未配置 token 的 deployment 不需要。 */
  adminKey?: string;
  /** 测试注入的 fetch；默认使用全局 fetch。 */
  fetchImpl?: typeof fetch;
}

/** `isRecord` 用于校验用户输入的 JSON 是否为对象（数组不算）。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 规范化用户输入的 deployment 地址。
 *
 * - 去掉首尾空白和末尾斜杠，避免拼出 `//_dashboard/api`；
 * - 没有协议时补 `http://`，方便在输入框里直接写 `localhost:8787`。
 */
export function normalizeDeploymentUrl(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) throw new Error("Deployment URL 不能为空");

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`无法解析 Deployment URL：${input}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Deployment URL 必须是 http(s) 地址");
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

/** 拼接 dashboard API 地址；导出出来方便单测。 */
export function dashboardApiUrl(deploymentUrl: string, path: string): string {
  return `${normalizeDeploymentUrl(deploymentUrl)}/_dashboard/api/${path.replace(/^\/+/, "")}`;
}

/**
 * 创建 dashboard API 客户端。
 *
 * 返回值里的每个方法都对应 `DashboardService.handleApi` 的一个路由，
 * 页面不需要知道 URL 拼接和错误解析细节。
 */
export function createDashboardClient(options: DashboardClientOptions) {
  const deploymentUrl = normalizeDeploymentUrl(options.deploymentUrl);
  const fetchImpl = options.fetchImpl ?? fetch;

  /**
   * 把 core 返回的相对文件 URL 解析成绝对地址。
   *
   * core 默认返回 `/_storage/file/<id>`，同源前端可以直接使用；dashboard
   * 前端通常跑在 5174，需要显式拼上 deploymentUrl 才能正确预览/下载。
   */
  function resolveAssetUrl(value: string): string {
    try {
      return new URL(value, deploymentUrl).toString();
    } catch {
      return value;
    }
  }

  function mapFile(file: StorageFile): StorageFile {
    return { ...file, url: resolveAssetUrl(file.url) };
  }

  async function request<T>(
    path: string,
    init: RequestInit = {},
    requestOptions: { jsonBody?: boolean } = {},
  ): Promise<T> {
    const headers = new Headers(init.headers);
    // 默认把 body 当成 JSON；文件上传等原始 body 通过 jsonBody=false 关闭。
    if (init.body !== undefined && requestOptions.jsonBody !== false) {
      headers.set("content-type", "application/json");
    }
    if (options.adminKey) headers.set("x-vultro-admin-key", options.adminKey);

    const response = await fetchImpl(dashboardApiUrl(deploymentUrl, path), {
      ...init,
      headers,
    });

    const text = await response.text();
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }

    if (!response.ok) {
      const message =
        isRecord(body) && typeof body.error === "string"
          ? body.error
          : `请求失败（HTTP ${response.status}）`;
      throw new DashboardApiError(message, response.status, body);
    }

    return body as T;
  }

  return {
    deploymentUrl,

    session: () => request<SessionInfo>("session"),

    /** 用 key 换取一次确认；404/401 会抛出带服务端提示的错误。 */
    login: (adminKey: string) =>
      request<{ ok: boolean }>("session", {
        method: "POST",
        body: JSON.stringify({ adminKey }),
      }),

    tables: () => request<TablesResponse>("tables"),

    schema: () => request<SchemaResponse>("schema"),

    documents: (table: string, query: DocumentsQuery = {}) => {
      const params = new URLSearchParams();
      params.set("limit", String(query.limit ?? 50));
      params.set("offset", String(query.offset ?? 0));
      if (query.search) params.set("search", query.search);
      return request<DocumentsResponse>(
        `tables/${encodeURIComponent(table)}?${params.toString()}`,
      );
    },

    insertDocument: (table: string, document: Record<string, unknown>) =>
      request<{ ok: boolean; id: string; version: number }>(
        `tables/${encodeURIComponent(table)}/insert`,
        { method: "POST", body: JSON.stringify({ document }) },
      ),

    patchDocument: (table: string, id: string, patch: Record<string, unknown>) =>
      request<{ ok: boolean; version: number }>(
        `tables/${encodeURIComponent(table)}/patch`,
        { method: "POST", body: JSON.stringify({ id, patch }) },
      ),

    deleteDocument: (table: string, id: string) =>
      request<{ ok: boolean; version: number }>(
        `tables/${encodeURIComponent(table)}/delete`,
        { method: "POST", body: JSON.stringify({ id }) },
      ),

    clearTable: (table: string) =>
      request<{ ok: boolean; deleted: number; version: number }>(
        `tables/${encodeURIComponent(table)}/clear`,
        { method: "POST", body: "{}" },
      ),

    functions: () => request<FunctionsResponse>("functions"),

    runFunction: (path: string, args: Record<string, unknown>) =>
      request<RunFunctionResponse>("functions/run", {
        method: "POST",
        body: JSON.stringify({ path, args }),
      }),

    logs: (filters: LogFilters = {}) => {
      const params = new URLSearchParams();
      if (filters.kind) params.set("kind", filters.kind);
      if (filters.status) params.set("status", filters.status);
      if (filters.search) params.set("search", filters.search);
      if (filters.limit !== undefined) params.set("limit", String(filters.limit));
      const query = params.toString();
      return request<LogsResponse>(query ? `logs?${query}` : "logs");
    },

    clearLogs: () => request<{ ok: boolean }>("logs/clear", { method: "POST", body: "{}" }),

    analytics: () => request<AnalyticsResponse>("analytics"),

    usage: () => request<UsageResponse>("usage"),

    backends: () => request<BackendStatus>("backends"),

    project: () =>
      request<{ ok: boolean; project: ProjectSettings }>("project"),

    updateProject: (input: { name?: string; projectName?: string; teamName?: string }) =>
      request<{ ok: boolean; project: ProjectSettings }>("project", {
        method: "PATCH",
        body: JSON.stringify(input),
      }),

    projectUsage: () => request<ProjectUsageResponse>("project/usage"),

    cloudAccount: () =>
      request<{
        ok: boolean;
        configured: boolean;
        team: { name: string; source: "local" | "cloud" };
        project: { name: string; source: "local" | "cloud" };
        billing: unknown | null;
        required?: { billingUrlEnv: string; billingTokenEnv: string };
        error?: string;
      }>("project/cloud-account"),

    cloudUsage: () =>
      request<{
        ok: boolean;
        configured: boolean;
        source: "cloudflare" | "unavailable";
        metrics?: {
          requests: number;
          errors: number;
          subrequests: number;
          periodDays: number;
        };
        required?: {
          apiTokenEnv: string;
          accountIdEnv: string;
          workerNameEnv: string;
        };
        error?: string;
      }>("project/usage/cloud"),

    domains: () => request<DomainsResponse>("project/domains"),

    addDomain: (domain: string) =>
      request<{ ok: boolean; domain: CustomDomain }>("project/domains", {
        method: "POST",
        body: JSON.stringify({ domain }),
      }),

    removeDomain: (domain: string) =>
      request<{ ok: boolean }>(
        `project/domains/${encodeURIComponent(domain)}/delete`,
        { method: "POST", body: "{}" },
      ),

    domainConfig: () =>
      request<{ ok: boolean; config: CloudflareDomainConfig }>(
        "project/domains/config",
      ),

    verifyDomain: (domain: string) =>
      request<{ ok: boolean; result: DomainVerificationResult }>(
        `project/domains/${encodeURIComponent(domain)}/verify`,
        { method: "POST", body: "{}" },
      ),

    /** 文件列表。 */
    storageFiles: async (query: { limit?: number; offset?: number } = {}) => {
      const params = new URLSearchParams();
      params.set("limit", String(query.limit ?? 50));
      params.set("offset", String(query.offset ?? 0));
      const response = await request<StorageListResponse>(`storage?${params.toString()}`);
      return { ...response, files: response.files.map(mapFile) };
    },

    /** 直接上传文件内容；返回新文件的元数据。 */
    uploadStorageFile: async (
      body: Blob | ArrayBuffer | Uint8Array,
      contentType?: string,
    ) => {
      const headers = new Headers();
      if (contentType) headers.set("content-type", contentType);
      const response = await request<{ ok: boolean; file: StorageFile }>(
        "storage/upload",
        { method: "POST", headers, body: body as BodyInit },
        { jsonBody: false },
      );
      return mapFile(response.file);
    },

    deleteStorageFile: (id: string) =>
      request<{ ok: boolean }>(`storage/${encodeURIComponent(id)}/delete`, {
        method: "POST",
        body: "{}",
      }),

    /** Deployment 快照列表。 */
    snapshots: async () => {
      const response = await request<{ ok: boolean; snapshots: SnapshotSummary[] }>(
        "snapshots",
      );
      return response.snapshots;
    },

    createSnapshot: (label: string) =>
      request<{ ok: boolean; snapshot: SnapshotSummary }>("snapshots", {
        method: "POST",
        body: JSON.stringify({ label }),
      }),

    restoreSnapshot: (id: string) =>
      request<{ ok: boolean; result: SnapshotRestoreResult }>(
        `snapshots/${encodeURIComponent(id)}/restore`,
        { method: "POST", body: "{}" },
      ),

    deleteSnapshot: (id: string) =>
      request<{ ok: boolean }>(`snapshots/${encodeURIComponent(id)}/delete`, {
        method: "POST",
        body: "{}",
      }),

    importSnapshot: (snapshot: unknown) =>
      request<{ ok: boolean; result: SnapshotRestoreResult }>("snapshots/import", {
        method: "POST",
        body: JSON.stringify(snapshot),
      }),

    snapshotUrl: (id: string) =>
      `${deploymentUrl}/_dashboard/api/snapshots/${encodeURIComponent(id)}`,

    /** 文档变更历史。 */
    history: (
      query: {
        table?: string;
        op?: string;
        docId?: string;
        limit?: number;
        offset?: number;
      } = {},
    ) => {
      const params = new URLSearchParams();
      if (query.table) params.set("table", query.table);
      if (query.op) params.set("op", query.op);
      if (query.docId) params.set("docId", query.docId);
      params.set("limit", String(query.limit ?? 50));
      params.set("offset", String(query.offset ?? 0));
      return request<HistoryResponse>(`history?${params.toString()}`);
    },

    /** 计划任务列表。 */
    schedules: (
      query: { state?: string; limit?: number; offset?: number } = {},
    ) => {
      const params = new URLSearchParams();
      if (query.state) params.set("state", query.state);
      params.set("limit", String(query.limit ?? 50));
      params.set("offset", String(query.offset ?? 0));
      return request<ScheduledJobsResponse>(`schedules?${params.toString()}`);
    },

    cancelSchedule: (id: string) =>
      request<{ ok: boolean }>(`schedules/${encodeURIComponent(id)}/cancel`, {
        method: "POST",
        body: "{}",
      }),

    runSchedule: (id: string) =>
      request<{ ok: boolean; job: ScheduledJob }>(
        `schedules/${encodeURIComponent(id)}/run`,
        { method: "POST", body: "{}" },
      ),

    deleteSchedule: (id: string) =>
      request<{ ok: boolean }>(`schedules/${encodeURIComponent(id)}/delete`, {
        method: "POST",
        body: "{}",
      }),
  };
}

/** 客户端实例类型，页面通过 props 接收，方便测试时替换成假实现。 */
export type DashboardClient = ReturnType<typeof createDashboardClient>;
