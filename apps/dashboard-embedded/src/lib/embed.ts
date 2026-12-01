/**
 * ============================================================================
 * Embedded dashboard 协议
 * ============================================================================
 *
 * 这个应用兼容 Convex 的 embedded dashboard 协议（见
 * <https://dashboard-embedded.convex.dev/> 与官方文档）：
 *
 * 1. iframe 加载后主动向父页面发送：
 *
 *      { type: "dashboard-credentials-request" }
 *
 * 2. 父页面收到后回复（通常是 `event.source.postMessage(..., "*")`）：
 *
 *      {
 *        type: "dashboard-credentials",
 *        adminKey: "<deploy key>",
 *        deploymentUrl: "https://xxx.convex.cloud",
 *        deploymentName: "my-app",
 *        visiblePages: ["data", "functions"] // 可选
 *      }
 *
 * 3. `visiblePages` 只影响侧边栏展示；传空数组表示隐藏侧边栏。
 *
 * 因此任何已经接入 Convex embedded dashboard 的宿主页面，只需要把 iframe
 * 的 `src` 换成这个应用的地址，凭据协议不需要改。
 */

/** 前端发给父页面的凭据请求消息类型。 */
export const DASHBOARD_CREDENTIALS_REQUEST = "dashboard-credentials-request";

/** 父页面回复的凭据消息类型。 */
export const DASHBOARD_CREDENTIALS = "dashboard-credentials";

/**
 * 与 Convex dashboard 对齐的页面 key。
 *
 * 顺序也是侧边栏的展示顺序；`files` / `schedules` / `history` 当前是占位页，
 * 因为 `@vultro/core` 还没有实现 storage / scheduler / 历史版本。
 */
export const DASHBOARD_PAGE_KEYS = [
  "health",
  "data",
  "functions",
  "files",
  "schedules",
  "logs",
  "history",
  "settings",
] as const;

export type DashboardPageKey = (typeof DASHBOARD_PAGE_KEYS)[number];

/** 父页面通过 postMessage 传入的凭据。 */
export interface DashboardCredentials {
  adminKey?: string;
  deploymentUrl?: string;
  deploymentName?: string;
  visiblePages?: DashboardPageKey[];
}

export interface CredentialSubscriptionOptions {
  /**
   * 只接受来自这个窗口的消息；默认 `window.parent`。
   *
   * 顶层页面里 `window.parent === window`，因此本地调试时给自己的
   * `postMessage` 也能被接收。
   */
  parentWindow?: Window | null;
  /** 可选：额外要求父页面的 origin，适合部署时固定 embedder。 */
  parentOrigin?: string;
}

/** 判断字符串是否是合法的 dashboard 页面 key。 */
export function isDashboardPageKey(value: unknown): value is DashboardPageKey {
  return typeof value === "string" && (DASHBOARD_PAGE_KEYS as readonly string[]).includes(value);
}

/**
 * 校验并提取 postMessage 里的凭据。
 *
 * - 只接受 `type === "dashboard-credentials"` 的对象；
 * - 字段类型不对时忽略该字段，而不是整体失败（宿主可能只传一部分）；
 * - `visiblePages` 过滤掉未知页面，保留空数组语义（隐藏侧边栏）。
 */
export function parseDashboardCredentials(data: unknown): DashboardCredentials | null {
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;
  if (record.type !== DASHBOARD_CREDENTIALS) return null;

  const credentials: DashboardCredentials = {};
  if (typeof record.adminKey === "string" && record.adminKey) {
    credentials.adminKey = record.adminKey;
  }
  if (typeof record.deploymentUrl === "string" && record.deploymentUrl) {
    credentials.deploymentUrl = record.deploymentUrl;
  }
  if (typeof record.deploymentName === "string" && record.deploymentName) {
    credentials.deploymentName = record.deploymentName;
  }
  if (Array.isArray(record.visiblePages)) {
    credentials.visiblePages = record.visiblePages.filter(isDashboardPageKey);
  }
  return credentials;
}

/**
 * 向父页面请求凭据。
 *
 * 使用 `"*"` 作为 targetOrigin 是协议本身的要求：iframe 在拿到凭据前
 * 并不知道父页面是谁。真正敏感的是父页面回复的消息，因此接收端会校验
 * `event.source === window.parent`（以及可选的 `parentOrigin`）。
 */
export function requestDashboardCredentials(target: Window = window.parent): void {
  target.postMessage({ type: DASHBOARD_CREDENTIALS_REQUEST }, "*");
}

/**
 * 订阅父页面发来的凭据，返回取消订阅函数。
 *
 * 只接受 `parentWindow` 发来的消息，避免页面里其它 iframe 伪造凭据。
 */
export function subscribeDashboardCredentials(
  listener: (credentials: DashboardCredentials) => void,
  options: CredentialSubscriptionOptions = {},
): () => void {
  const parent = options.parentWindow ?? window.parent;

  const handler = (event: MessageEvent) => {
    if (parent && event.source !== parent) return;
    if (options.parentOrigin && event.origin !== options.parentOrigin) return;

    const credentials = parseDashboardCredentials(event.data);
    if (credentials) listener(credentials);
  };

  window.addEventListener("message", handler);
  return () => window.removeEventListener("message", handler);
}

/** 从 pathname 解析页面 key；未知路径回退到 `data`。 */
export function pageFromPath(pathname: string): DashboardPageKey {
  const segments = pathname.split("/").filter(Boolean);
  const last = segments[segments.length - 1];
  return isDashboardPageKey(last) ? last : "data";
}

/** 生成页面链接，自动带上 Vite 的 base（支持部署在子路径）。 */
export function pageHref(page: DashboardPageKey): string {
  // Bun / 单元测试环境没有 Vite 注入的 BASE_URL，回退到根路径。
  const env = import.meta.env as { BASE_URL?: string } | undefined;
  const base = (env?.BASE_URL ?? "/").replace(/\/+$/, "");
  return `${base}/${page}`;
}

/**
 * 判断页面是否应该出现在侧边栏。
 *
 * - `visiblePages === undefined`：没有限制，全部展示；
 * - 空数组：按 Convex 文档语义隐藏整个侧边栏；
 * - 其它：只展示列出的页面。
 */
export function isPageVisible(
  page: DashboardPageKey,
  visiblePages: DashboardPageKey[] | undefined,
): boolean {
  if (visiblePages === undefined) return true;
  return visiblePages.includes(page);
}
