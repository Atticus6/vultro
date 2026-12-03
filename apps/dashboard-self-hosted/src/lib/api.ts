/**
 * 与 Vultro / Convex 部署通信的 HTTP 辅助函数。
 *
 * Dashboard 同时使用两条通道：
 * - WebSocket（`convex/react` 的 `ConvexReactClient`）：实时订阅系统 UDF；
 * - HTTP（本文件）：`/api/check_admin_key`、`/api/usage`、`/api/wrangler` 之外的
 *   官方兼容接口，以及日志轮询。
 *
 * 所有请求都带 `Authorization: Convex <admin key>`，这是 Vultro 核心
 * 识别 dashboard 管理员的协议；不要改成 Bearer 或自定义头，否则
 * `/api/usage` 等系统接口会返回 403。
 */

/** 一次成功登录后的部署信息。 */
export interface DeploymentTarget {
  /** 规范化后的部署地址，不含结尾斜杠。 */
  url: string;
  /** 管理员密钥；只存在 sessionStorage，不写日志。 */
  adminKey: string;
  /** 部署显示名；自托管场景允许为空。 */
  name?: string;
}

/** `check_admin_key` 的返回值。 */
export interface DeploymentPermissions {
  /** 允许的操作列表；空数组表示完整管理员权限。 */
  allowedOps: string[];
  /** 是否只读（例如只读 admin key）。 */
  isReadOnly: boolean;
}

/**
 * 规范化用户输入的部署 URL。
 *
 * 允许 `localhost:8787`、`127.0.0.1:8787/v1` 这类省略协议的写法，默认补
 * `http://`；显式写了 https 的地址保持原样。只接受 http/https，避免把
 * `javascript:` 之类的内容当成地址去 fetch。
 */
export function normalizeDeploymentUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const withProtocol = /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  try {
    const url = new URL(withProtocol);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    // 结尾斜杠会在拼接 `/api/...` 时产生双斜杠，统一去掉。
    return url.href.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/**
 * 拼接部署地址与 API 路径。
 *
 * 部署可能挂在 `/v1` 这样的前缀下（见 `apps/play-cloudflare/vultro.config.ts`），
 * 因此不能假设 API 一定在根路径；先把 base 的尾斜杠、path 的首斜杠
 * 都去掉，再拼一次。
 */
export function joinUrlPath(base: string, path: string): string {
  const left = base.replace(/\/+$/, "");
  const right = path.replace(/^\/+/, "");
  return `${left}/${right}`;
}

/** 生成 dashboard 请求头；其它模块（metrics / settings）也复用它。 */
export function authHeaders(adminKey: string): HeadersInit {
  return {
    "Content-Type": "application/json",
    Authorization: `Convex ${adminKey}`,
    "Convex-Client": "dashboard-0.0.0",
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 500;
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * 登录失败的原因。区分「凭据不对」「地址连不上」「地址格式不对」，
 * 这样登录页能给出可操作的提示，而不是统一报「URL 或 key 无效」。
 *
 * 实际排查中最常见的是 `unauthorized`：Vultro 的 Cloudflare 运行时
 * 默认不信任 localhost，必须显式配置 `VULTRO_ADMIN_TOKEN` 或
 * `VULTRO_TRUST_LOCALHOST=true`，否则 `/api/usage` 会返回 403。
 */
export type DeploymentCheckFailure = "invalid-url" | "unauthorized" | "unreachable";

/** 登录校验结果：成功时带权限，失败时带可展示的原因。 */
export type DeploymentCheckResult =
  | { ok: true; permissions: DeploymentPermissions }
  | { ok: false; reason: DeploymentCheckFailure };

/**
 * 校验 deployment URL + admin key 是否可用。
 *
 * 先请求 `/api/check_admin_key`（Convex 官方协议，404 视为旧后端、允许
 * 全部操作），再用 `/api/usage` 做一次真正的鉴权请求：
 *
 * - Vultro 的 `check_admin_key` 为了兼容官方 dashboard 总是返回 200，
 *   单看它无法发现错误的 admin key；
 * - `/api/usage` 注册在 `requireSystem` 之后，401 / 403 才是「密钥错误」
 *   或「部署未放行 localhost」的可靠信号。
 *
 * 网络错误重试 3 次后返回 `unreachable`，调用方可据此提示检查地址 /
 * 网络 / CORS，而不是误导用户去改 admin key。
 */
export async function checkDeploymentInfo(
  deploymentUrl: string,
  adminKey: string,
): Promise<DeploymentCheckResult> {
  const url = normalizeDeploymentUrl(deploymentUrl);
  if (!url || !adminKey.trim()) return { ok: false, reason: "invalid-url" };

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      const response = await fetch(joinUrlPath(url, "/api/check_admin_key"), {
        method: "GET",
        headers: authHeaders(adminKey),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.status === 404) {
        // 旧后端没有这个端点，按完整权限放行。
        return { ok: true, permissions: { allowedOps: [], isReadOnly: false } };
      }
      if (!response.ok) {
        // 鉴权拒绝无需重试：重试只会让用户多等 1 秒，结果不会变。
        if (response.status === 401 || response.status === 403) {
          return { ok: false, reason: "unauthorized" };
        }
        // 5xx 才算服务端抖动，值得重试一次。
        if (attempt === MAX_RETRIES - 1) {
          return { ok: false, reason: "unreachable" };
        }
        await sleep(RETRY_DELAY_MS);
        continue;
      }

      let permissions: DeploymentPermissions = {
        allowedOps: [],
        isReadOnly: false,
      };
      try {
        const body = (await response.json()) as {
          allowedOps?: string[];
          isReadOnly?: boolean;
        };
        permissions = {
          allowedOps: Array.isArray(body.allowedOps) ? body.allowedOps : [],
          isReadOnly: body.isReadOnly === true,
        };
      } catch {
        // 旧后端返回空 body，按完整权限处理。
      }

      // 第二次真正鉴权：确认 admin key 能访问系统接口。
      const probe = await fetch(joinUrlPath(url, "/api/usage"), {
        method: "GET",
        headers: authHeaders(adminKey),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (probe.status === 401 || probe.status === 403) {
        return { ok: false, reason: "unauthorized" };
      }
      return { ok: true, permissions };
    } catch {
      if (attempt === MAX_RETRIES - 1) {
        return { ok: false, reason: "unreachable" };
      }
      await sleep(RETRY_DELAY_MS);
    }
  }
  return { ok: false, reason: "unreachable" };
}

/** `/api/json_schemas` 的返回：表名 -> validator JSON。 */
export type JsonSchemas = Record<string, unknown>;

/** 读取表 validator；失败时返回空对象，页面仍然可以展示其它信息。 */
export async function fetchJsonSchemas(target: DeploymentTarget): Promise<JsonSchemas> {
  const response = await fetch(joinUrlPath(target.url, "/api/json_schemas"), {
    headers: authHeaders(target.adminKey),
  });
  if (!response.ok) {
    throw new Error(`Failed to load schema: HTTP ${response.status}`);
  }
  return (await response.json()) as JsonSchemas;
}

/** `/api/usage` 的返回。 */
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

/** 读取最近 500 条执行记录的聚合。 */
export async function fetchUsage(target: DeploymentTarget): Promise<UsageResponse> {
  const response = await fetch(joinUrlPath(target.url, "/api/usage"), {
    headers: authHeaders(target.adminKey),
  });
  if (!response.ok) {
    throw new Error(`Failed to load usage: HTTP ${response.status}`);
  }
  return (await response.json()) as UsageResponse;
}

/** 一条函数执行日志（`/api/app_metrics/stream_function_logs`）。 */
export interface FunctionLogEntry {
  kind: string;
  componentPath: string | null;
  identifier: string;
  udfType: "Query" | "Mutation" | "Action" | string;
  arguments: string[];
  logLines: string[];
  /** 秒级时间戳。 */
  timestamp: number;
  success: boolean | null;
  error: string | null;
  cachedResult: boolean;
  /** 秒。 */
  executionTime: number;
  requestId: string;
  executionId: string;
  returnBytes: number;
  caller: string;
  environment: string;
  identityType: string;
  usageStats: Record<string, number | null>;
  parentExecutionId: string | null;
  executionTimestamp: number;
}

export interface FunctionLogsResponse {
  entries: FunctionLogEntry[];
  /** 下一次请求应该使用的游标（毫秒）。 */
  newCursor: number;
}

/**
 * 拉取游标之后的函数日志。
 *
 * 这个接口返回的是**增量**：`cursor` 传上次的 `newCursor`，服务端只返回
 * 更新的条目。Dashboard 在内存里累积并限制上限，避免长时间打开页面后
 * 把标签页内存吃满。
 */
export async function fetchFunctionLogs(
  target: DeploymentTarget,
  cursor: number,
): Promise<FunctionLogsResponse> {
  const url = new URL(joinUrlPath(target.url, "/api/app_metrics/stream_function_logs"));
  url.searchParams.set("cursor", String(cursor));
  const response = await fetch(url, {
    headers: authHeaders(target.adminKey),
  });
  if (!response.ok) {
    throw new Error(`Failed to load logs: HTTP ${response.status}`);
  }
  return (await response.json()) as FunctionLogsResponse;
}

/**
 * CLI 匿名模式暴露的当前部署凭据。
 *
 * 自托管 dashboard 自身没有这个接口（返回 404），但把 dashboard 挂到
 * CLI 后面时可以复用同一套自动登录逻辑，和官方 self-hosted dashboard
 * 的行为保持一致。
 */
export interface CurrentDeployment {
  name: string;
  url: string;
  adminKey: string;
}

export async function fetchCurrentDeployment(): Promise<CurrentDeployment | null> {
  let response: Response;
  try {
    response = await fetch("/api/current_deployment");
  } catch {
    return null;
  }
  if (!response.ok) return null;
  try {
    const body = (await response.json()) as Partial<CurrentDeployment>;
    if (
      typeof body.name !== "string" ||
      typeof body.url !== "string" ||
      typeof body.adminKey !== "string"
    ) {
      return null;
    }
    return { name: body.name, url: body.url, adminKey: body.adminKey };
  } catch {
    return null;
  }
}

/** 平台设置接口里的 usage limit 形状（与 core 的 UsageLimit 对齐）。 */
export interface UsageLimit {
  id: string;
  metric: string;
  window: "day" | "month";
  limitType: "warning" | "disable";
  limit: number;
  enabled: boolean;
}

/** 读取当前部署配置的用量限制。 */
export async function fetchUsageLimits(target: DeploymentTarget): Promise<UsageLimit[]> {
  const response = await fetch(joinUrlPath(target.url, "/list_usage_limits"), {
    headers: authHeaders(target.adminKey),
  });
  if (!response.ok) {
    throw new Error(`Failed to load usage limits: HTTP ${response.status}`);
  }
  const body = (await response.json()) as { usageLimits?: UsageLimit[] };
  return Array.isArray(body.usageLimits) ? body.usageLimits : [];
}

/** 创建一条用量限制。 */
export async function createUsageLimit(
  target: DeploymentTarget,
  config: Omit<UsageLimit, "id">,
): Promise<UsageLimit> {
  const response = await fetch(joinUrlPath(target.url, "/create_usage_limit"), {
    method: "POST",
    headers: authHeaders(target.adminKey),
    body: JSON.stringify(config),
  });
  if (!response.ok) {
    throw new Error(`Failed to create usage limit: HTTP ${response.status}`);
  }
  return (await response.json()) as UsageLimit;
}

/** 删除一条用量限制。 */
export async function deleteUsageLimit(
  target: DeploymentTarget,
  id: string,
): Promise<void> {
  const response = await fetch(
    joinUrlPath(target.url, `/delete_usage_limit/${encodeURIComponent(id)}`),
    { method: "POST", headers: authHeaders(target.adminKey) },
  );
  if (!response.ok) {
    throw new Error(`Failed to delete usage limit: HTTP ${response.status}`);
  }
}

/** `/get_current_usage` 的返回：每个指标包含今日 / 本月累计。 */
export type CurrentUsage = Record<
  string,
  { usage: { current_day: number; current_month: number } }
>;

/** 读取当前计费用量（基于内存日志聚合）。 */
export async function fetchCurrentUsage(target: DeploymentTarget): Promise<CurrentUsage> {
  const response = await fetch(joinUrlPath(target.url, "/get_current_usage"), {
    headers: authHeaders(target.adminKey),
  });
  if (!response.ok) {
    throw new Error(`Failed to load current usage: HTTP ${response.status}`);
  }
  const body = (await response.json()) as { metrics?: CurrentUsage };
  return body.metrics ?? {};
}

/**
 * 请求暂停 / 恢复部署。
 *
 * 官方 dashboard 的 Pause Deployment 走平台根路径；Vultro 保留了这两个
 * 兼容端点。注意：当前核心只返回成功，不持久化暂停状态，也不会真的拒绝
 * 后续函数调用——真正的停服由部署平台负责。
 */
export async function setDeploymentPaused(
  target: DeploymentTarget,
  paused: boolean,
): Promise<void> {
  const response = await fetch(
    joinUrlPath(target.url, paused ? "/pause_deployment" : "/unpause_deployment"),
    {
      method: "POST",
      headers: authHeaders(target.adminKey),
      body: JSON.stringify({}),
    },
  );
  if (!response.ok) {
    throw new Error(`Failed to update deployment status: HTTP ${response.status}`);
  }
}
