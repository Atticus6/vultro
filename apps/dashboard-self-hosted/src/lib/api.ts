/**
 * HTTP helpers for talking to a Vultro / Convex deployment.
 *
 * The dashboard uses two channels at once:
 * - WebSocket (`convex/react`'s `ConvexReactClient`): live system UDF subscriptions;
 * - HTTP (this file): the official-compatible endpoints (`/api/check_admin_key`,
 *   `/api/usage`, ...) plus log polling; `/api/wrangler` is Vultro-specific.
 *
 * 有 Admin Key 时使用 `Authorization: Convex <admin key>`。本地免密连接由后端校验。
 */

/** Deployment info produced by a successful login. */
export interface DeploymentTarget {
  /** Normalised deployment address without a trailing slash. */
  url: string;
  /** 管理密钥保存在 sessionStorage。本地免密连接使用空字符串。 */
  adminKey: string;
  /** Deployment display name; may be empty for self-hosted setups. */
  name?: string;
}

/** Return value of `check_admin_key`. */
export interface DeploymentPermissions {
  /** Allowed operations; an empty array means full admin access. */
  allowedOps: string[];
  /** Whether the key is read-only (for example a read-only admin key). */
  isReadOnly: boolean;
}

/**
 * Normalise a deployment URL entered by the user.
 *
 * Accepts schemeless forms such as `localhost:8787` or `127.0.0.1:8787/v1`,
 * prefixing `http://` by default, and leaves explicit https addresses alone.
 * Only http/https is accepted so values like `javascript:` never reach fetch.
 */
export function normalizeDeploymentUrl(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  // Schemeless URLs inherit the dashboard's protocol. On an https deployment a
  // schemeless host used to become http://, which the browser blocks as mixed
  // content and surfaces as "unreachable / check CORS". Localhost is exempt from
  // mixed-content blocking, so it keeps http for local deployments.
  const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(trimmed);
  const defaultProtocol =
    typeof window !== "undefined" && window.location.protocol === "https:" && !isLocal
      ? "https:"
      : "http:";
  const withProtocol = /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//.test(trimmed)
    ? trimmed
    : `${defaultProtocol}//${trimmed}`;
  try {
    const url = new URL(withProtocol);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    // A trailing slash would double up when appending `/api/...`, so strip it.
    return url.href.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/** 判断部署地址是否可尝试免密连接，最终权限由部署的 HTTP 探测接口校验。 */
export function isLocalDeploymentUrl(input: string): boolean {
  const normalized = normalizeDeploymentUrl(input);
  if (!normalized) return false;
  return ["localhost", "127.0.0.1", "[::1]"].includes(new URL(normalized).hostname);
}

/**
 * Join the deployment address with an API path.
 *
 * A deployment may live under a prefix such as `/v1` (see
 * `plays/play-cloudflare/vultro.config.ts`), so the API is not necessarily at the
 * root; strip the base's trailing slash and the path's leading slash, then join.
 */
export function joinUrlPath(base: string, path: string): string {
  const left = base.replace(/\/+$/, "");
  const right = path.replace(/^\/+/, "");
  return `${left}/${right}`;
}

/** 构建 Dashboard 请求头，本地免密连接无需发送 Authorization。 */
export function authHeaders(adminKey: string): HeadersInit {
  return {
    "Content-Type": "application/json",
    ...(adminKey.trim() ? { Authorization: `Convex ${adminKey}` } : {}),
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
 * Reason a login failed. Distinguishes bad credentials, an unreachable address and
 * a malformed address, so the page gives actionable advice instead of "invalid URL or key".
 *
 * In practice `unauthorized` is the most common case: a remote deployment requires
 * `Authorization: Convex <key>` matching `VULTRO_ADMIN_TOKEN`; local development
 * lets requests from this machine through without any configuration.
 */
export type DeploymentCheckFailure = "invalid-url" | "unauthorized" | "unreachable";

/** Login check result: permissions on success, a displayable reason on failure. */
export type DeploymentCheckResult =
  | { ok: true; permissions: DeploymentPermissions }
  | { ok: false; reason: DeploymentCheckFailure };

/**
 * Validate that a deployment URL + admin key pair works.
 *
 * First requests `/api/check_admin_key` (official Convex protocol; a 404 means an
 * old backend that allows every operation), then a real authenticated request:
 *
 * - Vultro's `check_admin_key` always returns 200 for official-dashboard
 *   compatibility, so on its own it cannot detect a wrong admin key;
 * - `/api/usage` sits behind `requireSystem`, so 401 / 403 is the reliable signal
 *   for "wrong key" or "deployment does not allow localhost".
 *
 * Network errors are retried 3 times before `unreachable` is returned, so the caller
 * can point at address / network / CORS instead of blaming the admin key.
 */
export async function checkDeploymentInfo(
  deploymentUrl: string,
  adminKey: string,
): Promise<DeploymentCheckResult> {
  const url = normalizeDeploymentUrl(deploymentUrl);
  const hasKey = Boolean(adminKey.trim());
  if (!url || (!hasKey && !isLocalDeploymentUrl(url))) {
    return { ok: false, reason: "invalid-url" };
  }

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      const response = await fetch(joinUrlPath(url, "/api/check_admin_key"), {
        method: "GET",
        headers: authHeaders(adminKey),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.status === 404 && hasKey) {
        // Old backend without this endpoint: allow every operation.
        return { ok: true, permissions: { allowedOps: [], isReadOnly: false } };
      }
      if (!response.ok && response.status !== 404) {
        // No point retrying an auth rejection; it only makes the user wait longer.
        if (response.status === 401 || response.status === 403) {
          return { ok: false, reason: "unauthorized" };
        }
        // Only 5xx counts as a server hiccup worth one retry.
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
        // Old backend returned an empty body: treat it as full access.
      }

      // Second pass performs real auth: confirm the key can use system endpoints.
      const probe = await fetch(joinUrlPath(url, "/api/usage"), {
        method: "GET",
        headers: authHeaders(adminKey),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (probe.status === 401 || probe.status === 403) {
        return { ok: false, reason: "unauthorized" };
      }
      // 免密时必须由真实的管理接口确认成功，不能按旧版 keyed 登录的规则放行。
      if (!hasKey && !probe.ok) return { ok: false, reason: "unreachable" };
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

/** `/api/json_schemas` response: table name -> validator JSON. */
export type JsonSchemas = Record<string, unknown>;

/** Read table validators; returns {} on failure so the page can still render. */
export async function fetchJsonSchemas(target: DeploymentTarget): Promise<JsonSchemas> {
  const response = await fetch(joinUrlPath(target.url, "/api/json_schemas"), {
    headers: authHeaders(target.adminKey),
  });
  if (!response.ok) {
    throw new Error(`Failed to load schema: HTTP ${response.status}`);
  }
  return (await response.json()) as JsonSchemas;
}

/** `/api/usage` response. */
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

/** Read the aggregate over the latest 500 execution records. */
export async function fetchUsage(target: DeploymentTarget): Promise<UsageResponse> {
  const response = await fetch(joinUrlPath(target.url, "/api/usage"), {
    headers: authHeaders(target.adminKey),
  });
  if (!response.ok) {
    throw new Error(`Failed to load usage: HTTP ${response.status}`);
  }
  return (await response.json()) as UsageResponse;
}

/** One function execution log entry (`/api/app_metrics/stream_function_logs`). */
export interface FunctionLogEntry {
  kind: string;
  componentPath: string | null;
  identifier: string;
  udfType: "Query" | "Mutation" | "Action" | string;
  arguments: string[];
  logLines: string[];
  /** Timestamp in seconds. */
  timestamp: number;
  success: boolean | null;
  error: string | null;
  cachedResult: boolean;
  /** Seconds. */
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
  /** Cursor the next request should use (milliseconds). */
  newCursor: number;
}

/**
 * Fetch function logs after the given cursor.
 *
 * The endpoint is **incremental**: pass the previous `newCursor` as `cursor` and the
 * server returns only newer entries. The dashboard accumulates them in memory with
 * a cap so a long-lived tab does not exhaust its memory.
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
 * Current deployment credentials exposed by the CLI in anonymous mode.
 *
 * The self-hosted dashboard has no such endpoint itself (it returns 404), but when
 * the dashboard is served behind the CLI it can reuse the same auto-login logic,
 * matching the behaviour of the official self-hosted dashboard.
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

/** Usage limit shape from the platform settings API (aligned with core's UsageLimit). */
export interface UsageLimit {
  id: string;
  metric: string;
  window: "day" | "month";
  limitType: "warning" | "disable";
  limit: number;
  enabled: boolean;
}

/** Read the usage limits configured for the current deployment. */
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

/** Create a usage limit. */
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

/** Delete a usage limit. */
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

/** `/get_current_usage` response: each metric carries today / month-to-date totals. */
export type CurrentUsage = Record<
  string,
  { usage: { current_day: number; current_month: number } }
>;

/** Read current metered usage (aggregated from in-memory logs). */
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
 * Request pausing / resuming the deployment.
 *
 * The official Pause Deployment action uses the platform root path; Vultro keeps
 * these two compatibility endpoints. Note the current core only returns success:
 * it neither persists the paused state nor rejects later calls — the platform stops the service.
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
