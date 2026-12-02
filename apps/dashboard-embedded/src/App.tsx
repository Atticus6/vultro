import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { Badge } from "@vultro/ui/components/badge";
import { Button } from "@vultro/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@vultro/ui/components/card";
import { Input } from "@vultro/ui/components/input";
import { FieldLabel } from "./components/json-editor";
import {
  createDashboardClient,
  normalizeDeploymentUrl,
  type DashboardClient,
  type SessionInfo,
} from "./lib/api";
import {
  DASHBOARD_PAGE_KEYS,
  isPageVisible,
  pageFromPath,
  pageHref,
  requestDashboardCredentials,
  subscribeDashboardCredentials,
  type DashboardPageKey,
} from "./lib/embed";
import { errorMessage } from "./lib/format";
import { DataPage } from "./pages/data-page";
import { FilesPage } from "./pages/files-page";
import { FunctionsPage } from "./pages/functions-page";
import { HealthPage } from "./pages/health-page";
import { HistoryPage } from "./pages/history-page";
import { LogsPage } from "./pages/logs-page";
import { SchedulesPage } from "./pages/schedules-page";
import { PlaceholderPage } from "./pages/placeholder-page";
import { SettingsPage } from "./pages/settings-page";

/** 本地开发时 `apps/play` 的默认地址；生产环境由宿主通过参数 / 凭据传入。 */
const DEFAULT_DEPLOYMENT_URL = "http://localhost:8787";

/** admin key 的 sessionStorage 前缀：按 deployment 隔离，避免串环境。 */
const KEY_PREFIX = "vultro_dashboard_key:";

/** 侧边栏与页面标题的元数据。顺序与 Convex embedded dashboard 的页面 key 一致。 */
const PAGE_META: Record<DashboardPageKey, { label: string; description: string }> = {
  health: { label: "概览", description: "Deployment 健康状态、schema 与统计" },
  data: { label: "数据", description: "浏览、搜索和编辑文档" },
  functions: { label: "函数", description: "运行 query / mutation / action" },
  files: { label: "文件", description: "ctx.storage 文件上传与下载" },
  schedules: { label: "计划任务", description: "ctx.scheduler 定时任务" },
  logs: { label: "日志", description: "函数执行日志" },
  history: { label: "历史", description: "文档变更历史" },
  settings: { label: "设置", description: "连接信息与嵌入方式" },
};

type Status = "loading" | "ready" | "auth" | "error" | "waiting";

/**
 * 解析初始 deployment 地址。
 *
 * - 查询参数 `?deploymentUrl=` 优先，方便独立打开与自动化测试；
 * - 顶层页面（非 iframe）默认连接本地 `http://localhost:8787`；
 * - 作为 iframe 嵌入时返回 `null`，等待宿主通过 postMessage 提供凭据，
 *   与 Convex embedded dashboard「先显示登录/等待状态」的行为一致。
 */
function initialDeploymentUrl(): string | null {
  const fromQuery = new URLSearchParams(window.location.search).get("deploymentUrl");
  if (fromQuery) {
    try {
      return normalizeDeploymentUrl(fromQuery);
    } catch {
      return null;
    }
  }
  return window.parent === window ? DEFAULT_DEPLOYMENT_URL : null;
}

/** 模块加载时只计算一次，避免重复读取 URL / 判断是否被嵌入。 */
const INITIAL_DEPLOYMENT_URL = initialDeploymentUrl();

/** 没有显式 deploymentName 时用 host 作为默认展示名。 */
function defaultDeploymentName(url: string | null): string {
  if (!url) return "";
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

/** 从 sessionStorage 读取某个 deployment 的 admin key。 */
function readStoredKey(deploymentUrl: string): string | null {
  try {
    return window.sessionStorage.getItem(KEY_PREFIX + deploymentUrl);
  } catch {
    return null;
  }
}

/**
 * 写入 / 清除 admin key。
 *
 * 按 AGENTS.md 的约定：只能存在当前标签页的 sessionStorage，
 * 不能写 localStorage / Cookie，关闭标签页即清除。
 */
function storeKey(deploymentUrl: string, key: string | null): void {
  try {
    if (key) window.sessionStorage.setItem(KEY_PREFIX + deploymentUrl, key);
    else window.sessionStorage.removeItem(KEY_PREFIX + deploymentUrl);
  } catch {
    // 隐私模式下 sessionStorage 可能不可用，忽略即可，不影响当前会话。
  }
}

/**
 * Dashboard 应用外壳。
 *
 * 负责：
 * - 解析 deployment 地址（查询参数 / postMessage 凭据 / 默认本地地址）；
 * - 处理 admin key 登录、只读模式与错误状态；
 * - 处理页面路由（与 Convex dashboard 的页面 key 对齐）；
 * - 把 client 传给各个页面，页面本身只关心自己的数据。
 */
export function App() {
  const [deploymentUrl, setDeploymentUrl] = useState<string | null>(INITIAL_DEPLOYMENT_URL);
  const deploymentRef = useRef<string | null>(deploymentUrl);
  deploymentRef.current = deploymentUrl;

  const [deploymentName, setDeploymentName] = useState(
    () =>
      new URLSearchParams(window.location.search).get("deploymentName") ??
      defaultDeploymentName(INITIAL_DEPLOYMENT_URL),
  );
  const [visiblePages, setVisiblePages] = useState<DashboardPageKey[] | undefined>(undefined);
  const [adminKey, setAdminKey] = useState<string | null>(() =>
    INITIAL_DEPLOYMENT_URL ? readStoredKey(INITIAL_DEPLOYMENT_URL) : null,
  );
  const [embedded] = useState(() => window.parent !== window);

  const [page, setPage] = useState<DashboardPageKey>(() => pageFromPath(window.location.pathname));
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [status, setStatus] = useState<Status>("loading");
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const [reloadToken, setReloadToken] = useState(0);
  const loadRequest = useRef(0);

  const client = useMemo(
    () =>
      deploymentUrl
        ? createDashboardClient({ deploymentUrl, adminKey: adminKey ?? undefined })
        : null,
    [adminKey, deploymentUrl],
  );

  /**
   * 拉取 session 并在需要时验证 admin key。
   *
   * `/session` 允许匿名访问，只告诉我们「要不要 key」；带 key 时再 POST 一次
   * `/session` 做真实验证，避免进入后台后每个请求都 401。
   */
  const loadSession = useCallback(async () => {
    const requestId = ++loadRequest.current;
    const isCurrent = () => requestId === loadRequest.current;
    if (!client) {
      // 嵌入模式还没有收到 deploymentUrl：保持等待状态，不请求任何地址。
      if (isCurrent()) setStatus("waiting");
      return;
    }
    setStatus((current) => (current === "ready" ? current : "loading"));
    setConnectionError(null);
    try {
      const info = await client.session();
      if (!isCurrent()) return;
      setSession(info);

      if (!info.authRequired) {
        setAuthError(null);
        setStatus("ready");
        return;
      }
      if (!adminKey) {
        setStatus("auth");
        return;
      }

      try {
        await client.login(adminKey);
        if (!isCurrent()) return;
        setAuthError(null);
        setStatus("ready");
      } catch (loginError) {
        if (!isCurrent()) return;
        setAuthError(errorMessage(loginError));
        setStatus("auth");
      }
    } catch (error) {
      if (!isCurrent()) return;
      setConnectionError(errorMessage(error));
      setStatus("error");
    }
  }, [adminKey, client]);

  useEffect(() => {
    void loadSession();
  }, [loadSession, reloadToken]);

  // 切换 deployment 时先清空旧 session，避免短暂展示上一个 deployment 的数据。
  useEffect(() => {
    setSession(null);
  }, [deploymentUrl]);

  /**
   * 嵌入协议：父页面通过 postMessage 传入 adminKey / deploymentUrl /
   * deploymentName / visiblePages。独立打开时也会发一次请求，顶层页面的
   * parent 是自身，监听器不会拿到凭据，因此没有副作用。
   */
  useEffect(() => {
    const parent = window.parent;
    const parentOrigin =
      new URLSearchParams(window.location.search).get("parentOrigin") ?? undefined;

    const unsubscribe = subscribeDashboardCredentials(
      (credentials) => {
        if (credentials.deploymentUrl) {
          try {
            const next = normalizeDeploymentUrl(credentials.deploymentUrl);
            setDeploymentUrl(next);
            if (credentials.adminKey) {
              storeKey(next, credentials.adminKey);
              setAdminKey(credentials.adminKey);
            } else {
              setAdminKey(readStoredKey(next));
            }
          } catch (error) {
            setAuthError(errorMessage(error));
          }
        } else if (credentials.adminKey && deploymentRef.current) {
          // 宿主只更新 key 时沿用当前 deployment。
          const current = deploymentRef.current;
          storeKey(current, credentials.adminKey);
          setAdminKey(credentials.adminKey);
        }

        if (credentials.deploymentName) setDeploymentName(credentials.deploymentName);
        if (credentials.visiblePages) setVisiblePages(credentials.visiblePages);
      },
      { parentWindow: parent, parentOrigin },
    );

    requestDashboardCredentials(parent);
    return unsubscribe;
  }, []);

  // 浏览器前进 / 后退时同步页面状态。
  useEffect(() => {
    const handlePopState = () => setPage(pageFromPath(window.location.pathname));
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);

  const navigate = useCallback((next: DashboardPageKey) => {
    const current = pageFromPath(window.location.pathname);
    if (next !== current) window.history.pushState({}, "", pageHref(next));
    setPage(next);
  }, []);

  const refresh = () => {
    setRefreshToken((value) => value + 1);
    setReloadToken((value) => value + 1);
  };

  /** 清除 admin key 并回到登录页；deployment 本身不变。 */
  const lock = () => {
    if (!deploymentRef.current) return;
    storeKey(deploymentRef.current, null);
    setAdminKey(null);
    setSession(null);
    setStatus("auth");
    setAuthError(null);
  };

  const handleLogin = async (nextUrl: string, key: string) => {
    setAuthError(null);
    let normalized: string;
    try {
      normalized = normalizeDeploymentUrl(nextUrl);
    } catch (error) {
      setAuthError(errorMessage(error));
      return;
    }

    try {
      const probe = createDashboardClient({ deploymentUrl: normalized, adminKey: key });
      await probe.login(key);
      storeKey(normalized, key);
      setDeploymentUrl(normalized);
      setAdminKey(key);
      setStatus("loading");
      setReloadToken((value) => value + 1);
    } catch (error) {
      setAuthError(errorMessage(error));
    }
  };

  if (status === "error") {
    return (
      <CenteredLayout>
        <Card className="w-full max-w-md">
          <CardHeader>
            <CardTitle>无法连接 deployment</CardTitle>
            <CardDescription className="break-all font-mono text-xs">
              {deploymentUrl ?? "-"}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="text-sm text-destructive">{connectionError}</p>
            <div className="flex gap-2">
              <Button onClick={() => void loadSession()}>重试</Button>
              <Button
                variant="outline"
                onClick={() => {
                  setStatus("auth");
                  setAuthError(null);
                }}
              >
                修改地址
              </Button>
            </div>
          </CardContent>
        </Card>
      </CenteredLayout>
    );
  }

  if (status === "waiting") {
    return (
      <CenteredLayout>
        <WaitingCard
          onUseLocal={() => {
            setDeploymentUrl(DEFAULT_DEPLOYMENT_URL);
            setStatus("loading");
          }}
        />
      </CenteredLayout>
    );
  }

  if (status === "auth") {
    return (
      <CenteredLayout>
        <LoginCard
          key={deploymentUrl ?? "waiting"}
          deploymentUrl={deploymentUrl ?? DEFAULT_DEPLOYMENT_URL}
          embedded={embedded}
          authError={authError}
          onSubmit={handleLogin}
        />
      </CenteredLayout>
    );
  }

  if (!session || !client) {
    return (
      <CenteredLayout>
        <p className="text-sm text-muted-foreground">
          正在连接 {deploymentUrl ?? "deployment"}…
        </p>
      </CenteredLayout>
    );
  }

  const activeDeploymentUrl = client.deploymentUrl;
  const pages = DASHBOARD_PAGE_KEYS.filter((key) => isPageVisible(key, visiblePages));
  // Convex 的语义：visiblePages 传空数组表示隐藏整个侧边栏。
  const hideSidebar = visiblePages !== undefined && visiblePages.length === 0;
  // URL 可能指向宿主未授权的页面；侧边栏可见时收敛到第一个可见页面。
  const activePage =
    !hideSidebar && !pages.includes(page) && pages.length > 0 ? pages[0]! : page;
  const meta = PAGE_META[activePage];
  const readOnly = session.readOnly;

  return (
    <div className="min-h-screen bg-background text-foreground">
      <div className="mx-auto flex min-h-screen w-full max-w-[1440px]">
        {!hideSidebar && (
          <aside className="hidden w-56 shrink-0 flex-col border-r border-border/60 px-3 py-5 md:flex">
            <Brand deploymentName={deploymentName} embedded={embedded} />
            <nav className="mt-6 flex flex-col gap-1">
              {pages.map((key) => (
                <NavButton
                  key={key}
                  active={key === activePage}
                  onClick={() => navigate(key)}
                  label={PAGE_META[key].label}
                />
              ))}
            </nav>
            <div className="mt-auto space-y-1 border-t border-border/60 pt-3 text-[11px] text-muted-foreground">
              <p className="truncate font-mono" title={activeDeploymentUrl}>
                {activeDeploymentUrl}
              </p>
              <p>v{session.version}</p>
            </div>
          </aside>
        )}

        <div className="flex min-w-0 flex-1 flex-col">
          <header className="sticky top-0 z-10 border-b border-border/60 bg-background/90 px-4 py-3 backdrop-blur">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h1 className="truncate text-base font-semibold">{meta.label}</h1>
                  {readOnly && <Badge variant="outline">只读</Badge>}
                  {embedded && <Badge variant="secondary">Embedded</Badge>}
                </div>
                <p className="truncate text-xs text-muted-foreground">{meta.description}</p>
              </div>

              <div className="flex items-center gap-2">
                <Button variant="outline" size="sm" onClick={refresh}>
                  刷新
                </Button>
                {session.authRequired && (
                  <Button variant="ghost" size="sm" onClick={lock}>
                    锁定
                  </Button>
                )}
              </div>
            </div>

            {!hideSidebar && (
              <nav className="-mx-1 mt-2 flex gap-1 overflow-x-auto pb-1 md:hidden">
                {pages.map((key) => (
                  <NavButton
                    key={key}
                    active={key === activePage}
                    onClick={() => navigate(key)}
                    label={PAGE_META[key].label}
                    compact
                  />
                ))}
              </nav>
            )}
          </header>

          <main className="min-w-0 flex-1 px-4 py-5">
            <PageContent
              page={activePage}
              client={client}
              session={session}
              readOnly={readOnly}
              refreshToken={refreshToken}
              deploymentName={deploymentName}
              visiblePages={visiblePages}
              embedded={embedded}
              onRefresh={refresh}
              onLock={lock}
            />
          </main>
        </div>
      </div>
    </div>
  );
}

function PageContent({
  page,
  client,
  session,
  readOnly,
  refreshToken,
  deploymentName,
  visiblePages,
  embedded,
  onRefresh,
  onLock,
}: {
  page: DashboardPageKey;
  client: DashboardClient;
  session: SessionInfo;
  readOnly: boolean;
  refreshToken: number;
  deploymentName: string;
  visiblePages: DashboardPageKey[] | undefined;
  embedded: boolean;
  onRefresh: () => void;
  onLock: () => void;
}) {
  switch (page) {
    case "data":
      return <DataPage client={client} readOnly={readOnly} refreshToken={refreshToken} />;
    case "functions":
      return (
        <FunctionsPage client={client} readOnly={readOnly} refreshToken={refreshToken} />
      );
    case "logs":
      return <LogsPage client={client} readOnly={readOnly} refreshToken={refreshToken} />;
    case "files":
      return <FilesPage client={client} readOnly={readOnly} refreshToken={refreshToken} />;
    case "schedules":
      return (
        <SchedulesPage client={client} readOnly={readOnly} refreshToken={refreshToken} />
      );
    case "history":
      return (
        <HistoryPage
          client={client}
          readOnly={readOnly}
          refreshToken={refreshToken}
          onRestored={onRefresh}
        />
      );
    case "health":
      return <HealthPage client={client} readOnly={readOnly} refreshToken={refreshToken} />;
    case "settings":
      return (
        <SettingsPage
          client={client}
          session={session}
          deploymentName={deploymentName}
          visiblePages={visiblePages}
          embedded={embedded}
          onRefresh={onRefresh}
          onLock={onLock}
        />
      );
    default:
      return <PlaceholderPage page={page} />;
  }
}

/** 居中布局，用于启动、登录和错误这种整页状态。 */
function CenteredLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4 text-foreground">
      {children}
    </div>
  );
}

function Brand({ deploymentName, embedded }: { deploymentName: string; embedded: boolean }) {
  return (
    <div>
      <div className="flex items-center gap-2">
        <span className="text-sm font-semibold tracking-tight">Vultro</span>
        <Badge variant="outline">Dashboard</Badge>
      </div>
      <p className="mt-1 truncate text-xs text-muted-foreground">
        {deploymentName || (embedded ? "embedded" : "local")}
      </p>
    </div>
  );
}

function NavButton({
  active,
  label,
  onClick,
  compact,
}: {
  active: boolean;
  label: string;
  onClick: () => void;
  compact?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={[
        "rounded-lg text-sm transition-colors",
        compact ? "shrink-0 px-2.5 py-1" : "px-3 py-1.5 text-left",
        active
          ? "bg-muted text-foreground"
          : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
      ].join(" ")}
    >
      {label}
    </button>
  );
}

/**
 * 嵌入模式的等待页。
 *
 * 与 Convex embedded dashboard 一致：iframe 先显示等待 / 登录状态，
 * 收到宿主通过 postMessage 发来的 `dashboard-credentials` 后才开始连接。
 * 这里额外提供一个「连接本地 deployment」按钮，方便本地开发时手动进入。
 */
function WaitingCard({ onUseLocal }: { onUseLocal: () => void }) {
  return (
    <Card className="w-full max-w-md">
      <CardHeader>
        <CardTitle>等待宿主提供凭据</CardTitle>
        <CardDescription>
          页面正在等待宿主通过 postMessage 发送
          <code className="mx-1 font-mono">dashboard-credentials</code>
          （deploymentUrl / adminKey / deploymentName / visiblePages）。
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-xs leading-relaxed text-muted-foreground">
          这是 embedded dashboard 的标准启动流程：iframe 发出
          <code className="mx-1 font-mono">dashboard-credentials-request</code>，
          宿主收到后再回复凭据。独立打开本页时不会出现这个等待状态。
        </p>
        <Button variant="outline" size="sm" onClick={onUseLocal}>
          连接本地 deployment（localhost:8787）
        </Button>
      </CardContent>
    </Card>
  );
}

/** 登录卡片：独立打开时输入 deployment 地址 + admin key。 */
function LoginCard({
  deploymentUrl,
  embedded,
  authError,
  onSubmit,
}: {
  deploymentUrl: string;
  embedded: boolean;
  authError: string | null;
  onSubmit: (deploymentUrl: string, adminKey: string) => Promise<void>;
}) {
  const [url, setUrl] = useState(deploymentUrl);
  const [key, setKey] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!key.trim()) return;
    setSubmitting(true);
    try {
      await onSubmit(url, key.trim());
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card className="w-full max-w-md">
      <CardHeader>
        <CardTitle>连接 Vultro Dashboard</CardTitle>
        <CardDescription>
          {embedded
            ? "等待宿主页面通过 postMessage 传入凭据，也可以在这里手动输入 admin key。"
            : "输入 deployment 地址和 admin key。本地未配置 VULTRO_ADMIN_TOKEN 时可以直接进入。"}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={submit} className="space-y-3">
          <div className="space-y-1">
            <FieldLabel>Deployment URL</FieldLabel>
            <Input
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="http://localhost:8787"
              autoComplete="off"
            />
          </div>
          <div className="space-y-1">
            <FieldLabel>Admin key</FieldLabel>
            <Input
              type="password"
              value={key}
              onChange={(event) => setKey(event.target.value)}
              placeholder="VULTRO_ADMIN_TOKEN"
              autoComplete="current-password"
            />
          </div>
          {authError && <p className="text-xs text-destructive">{authError}</p>}
          <Button type="submit" className="w-full" disabled={submitting || !key.trim()}>
            {submitting ? "验证中…" : "连接"}
          </Button>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            key 只保存在当前标签页的 sessionStorage；嵌入模式下由宿主页面通过
            postMessage 提供，不会写入 URL。
          </p>
        </form>
      </CardContent>
    </Card>
  );
}
