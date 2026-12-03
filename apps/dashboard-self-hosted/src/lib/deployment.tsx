import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ConvexProvider, ConvexReactClient, useQuery } from "convex/react";
import {
  checkDeploymentInfo,
  fetchCurrentDeployment,
  normalizeDeploymentUrl,
  type DeploymentCheckFailure,
  type DeploymentPermissions,
  type DeploymentTarget,
} from "./api";
import { useI18n } from "./i18n";
import { translate, type Locale } from "./i18n/messages";

/**
 * Dashboard 的部署连接状态。
 *
 * 自托管 dashboard 可以在运行时连接任意部署，所以「连接哪一个」本身
 * 就是应用状态，而不是构建期常量。这个 Provider 负责：
 *
 * 1. 从 sessionStorage / 环境变量 / URL 参数 / iframe 消息里找出初始凭据；
 * 2. 用 `/api/check_admin_key` + `/api/usage` 校验账号密码；
 * 3. 校验通过后创建 `ConvexReactClient` 并 `setAdminAuth`，供所有页面订阅；
 * 4. 登出时清空 storage 并关闭 WebSocket。
 *
 * admin key 只写入 `sessionStorage`（关闭标签页即失效），不写 localStorage，
 * 也不进入 URL；日志和错误信息里都不会打印它。
 */

const STORAGE_URL_KEY = "vultro.dashboard.deploymentUrl";
const STORAGE_KEY_KEY = "vultro.dashboard.adminKey";
const STORAGE_NAME_KEY = "vultro.dashboard.deploymentName";

type ConnectionStatus = "checking" | "unauthenticated" | "ready";

interface DeploymentContextValue {
  status: ConnectionStatus;
  target: DeploymentTarget | null;
  permissions: DeploymentPermissions;
  error: string | null;
  connect: (input: {
    deploymentUrl: string;
    adminKey: string;
    deploymentName?: string;
  }) => Promise<boolean>;
  disconnect: () => void;
}

const DeploymentContext = createContext<DeploymentContextValue | null>(null);

/** 读取 sessionStorage，SSR / 隐私模式下失败时返回空串。 */
function readSession(key: string): string {
  try {
    return window.sessionStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function writeSession(key: string, value: string): void {
  try {
    if (value) window.sessionStorage.setItem(key, value);
    else window.sessionStorage.removeItem(key);
  } catch {
    // 隐私模式下 sessionStorage 可能不可写；退化为仅内存状态。
  }
}

interface BootstrapCredentials {
  url: string;
  key: string;
  name?: string;
  /** 来源，用于决定是否覆盖已保存的凭据。 */
  source: "query" | "env" | "storage" | "iframe";
}

/**
 * 从 URL 查询参数里取出凭据并从地址栏删除。
 *
 * 凭据留在地址栏会被浏览器历史、截图、聊天窗口记录，因此在首次读取后
 * 立即 `replaceState` 清掉。`url` / `key` 是简写，兼容手工调试。
 */
function readQueryCredentials(): BootstrapCredentials | null {
  const params = new URLSearchParams(window.location.search);
  const url = params.get("deploymentUrl") ?? params.get("url") ?? "";
  const key = params.get("adminKey") ?? params.get("key") ?? "";
  const name = params.get("deploymentName") ?? undefined;
  if (!url && !key) return null;
  params.delete("deploymentUrl");
  params.delete("adminKey");
  params.delete("url");
  params.delete("key");
  params.delete("deploymentName");
  const search = params.toString();
  const next = `${window.location.pathname}${search ? `?${search}` : ""}${window.location.hash}`;
  window.history.replaceState({}, "", next);
  return { url, key, name, source: "query" };
}

function readEnvCredentials(): BootstrapCredentials | null {
  const url = (import.meta.env.VITE_DEPLOYMENT_URL as string | undefined) ?? "";
  const key = (import.meta.env.VITE_ADMIN_KEY as string | undefined) ?? "";
  if (!url || !key) return null;
  return {
    url,
    key,
    name: (import.meta.env.VITE_DEPLOYMENT_NAME as string | undefined) ?? undefined,
    source: "env",
  };
}

function readStoredCredentials(): BootstrapCredentials | null {
  const url = readSession(STORAGE_URL_KEY);
  const key = readSession(STORAGE_KEY_KEY);
  if (!url || !key) return null;
  return {
    url,
    key,
    name: readSession(STORAGE_NAME_KEY) || undefined,
    source: "storage",
  };
}

export function DeploymentProvider({ children }: { children: ReactNode }) {
  const { locale } = useI18n();
  const [status, setStatus] = useState<ConnectionStatus>("checking");
  const [target, setTarget] = useState<DeploymentTarget | null>(null);
  const [permissions, setPermissions] = useState<DeploymentPermissions>({
    allowedOps: [],
    isReadOnly: false,
  });
  const [error, setError] = useState<string | null>(null);
  // 防止 React StrictMode 的二次 effect 重复发起登录 / 覆盖用户输入。
  const bootstrapped = useRef(false);

  const applyCredentials = useCallback(
    async (credentials: BootstrapCredentials): Promise<DeploymentCheckFailure | null> => {
      const normalized = normalizeDeploymentUrl(credentials.url);
      if (!normalized) {
        setError(failureMessage("invalid-url", locale));
        setStatus("unauthenticated");
        return "invalid-url";
      }
      setStatus("checking");
      setError(null);
      const result = await checkDeploymentInfo(normalized, credentials.key);
      if (!result.ok) {
        // 只清理同一份凭据，避免用户刚在表单里输入新值又被旧请求清空。
        clearStoredCredentials();
        setTarget(null);
        setStatus("unauthenticated");
        // 自动登录（query / env / storage / iframe）失败时保持一致：静默
        // 回到登录页，不把上一次尝试的错误当成当前输入的错误展示。
        setError(null);
        return result.reason;
      }
      writeSession(STORAGE_URL_KEY, normalized);
      writeSession(STORAGE_KEY_KEY, credentials.key);
      writeSession(STORAGE_NAME_KEY, credentials.name ?? "");
      setPermissions(result.permissions);
      setTarget({
        url: normalized,
        adminKey: credentials.key,
        ...(credentials.name ? { name: credentials.name } : {}),
      });
      setStatus("ready");
      return null;
    },
    [locale],
  );

  const connect = useCallback(
    async (input: {
      deploymentUrl: string;
      adminKey: string;
      deploymentName?: string;
    }): Promise<boolean> => {
      if (!input.adminKey.trim()) {
        setError(translate(locale, "deployment.adminKeyRequired"));
        return false;
      }
      if (!normalizeDeploymentUrl(input.deploymentUrl)) {
        setError(failureMessage("invalid-url", locale));
        return false;
      }
      const failure = await applyCredentials({
        url: input.deploymentUrl,
        key: input.adminKey,
        name: input.deploymentName,
        source: "query",
      });
      if (failure) {
        setError(failureMessage(failure, locale));
      }
      return failure === null;
    },
    [applyCredentials, locale],
  );

  const disconnect = useCallback(() => {
    clearStoredCredentials();
    setTarget(null);
    setPermissions({ allowedOps: [], isReadOnly: false });
    setStatus("unauthenticated");
    setError(null);
  }, []);

  useEffect(() => {
    if (bootstrapped.current) return;
    bootstrapped.current = true;

    const query = readQueryCredentials();
    const env = readEnvCredentials();
    const stored = readStoredCredentials();
    const initial = query ?? env ?? stored;
    if (initial) {
      void applyCredentials(initial);
      return;
    }

    // 官方 self-hosted dashboard 的 `build:export` 模式会尝试从 CLI 暴露的
    // `/api/current_deployment` 自动登录；默认关闭，避免每个部署都多一次 404。
    if (import.meta.env.VITE_USE_CURRENT_DEPLOYMENT_API === "true") {
      void fetchCurrentDeployment().then((current) => {
        if (!current) {
          setStatus("unauthenticated");
          return;
        }
        void applyCredentials({
          url: current.url,
          key: current.adminKey,
          name: current.name,
          source: "env",
        });
      });
      return;
    }

    setStatus("unauthenticated");
  }, [applyCredentials]);

  // 允许父窗口通过 postMessage 把凭据传给 iframe 里的 dashboard。
  // 协议与官方 self-hosted dashboard 一致：先请求，再接收。
  useEffect(() => {
    window.parent.postMessage({ type: "dashboard-credentials-request" }, "*");
    const handleMessage = (event: MessageEvent) => {
      const data = event.data as {
        type?: unknown;
        adminKey?: unknown;
        deploymentUrl?: unknown;
        deploymentName?: unknown;
      } | null;
      if (
        !data ||
        data.type !== "dashboard-credentials" ||
        typeof data.adminKey !== "string" ||
        typeof data.deploymentUrl !== "string"
      ) {
        return;
      }
      void applyCredentials({
        url: data.deploymentUrl,
        key: data.adminKey,
        name: typeof data.deploymentName === "string" ? data.deploymentName : undefined,
        source: "iframe",
      });
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [applyCredentials]);

  const value = useMemo<DeploymentContextValue>(
    () => ({ status, target, permissions, error, connect, disconnect }),
    [status, target, permissions, error, connect, disconnect],
  );

  return (
    <DeploymentContext.Provider value={value}>
      {target ? (
        <ConnectedDeployment target={target}>{children}</ConnectedDeployment>
      ) : (
        children
      )}
    </DeploymentContext.Provider>
  );
}

function clearStoredCredentials(): void {
  writeSession(STORAGE_URL_KEY, "");
  writeSession(STORAGE_KEY_KEY, "");
  writeSession(STORAGE_NAME_KEY, "");
}

/**
 * 创建并持有 Convex 客户端。
 *
 * `setAdminAuth` 必须在组件树挂载之前调用：页面的 `useQuery` 会立刻订阅
 * `_system/frontend/*`，如果认证晚一拍，服务端会先返回一次 403，日志页
 * 就会出现闪一下的错误。这里在 `useMemo` 里同步设置，`key` 变化时整体
 * 重建 Provider，旧客户端由 effect 关闭。
 */
function ConnectedDeployment({
  target,
  children,
}: {
  target: DeploymentTarget;
  children: ReactNode;
}) {
  // 客户端在 effect 里创建，而不是 useMemo：
  //
  // React StrictMode 在开发环境会「挂载 → 清理 → 再挂载」同一个组件。
  // 如果在 cleanup 里 `close()` 一个 useMemo 缓存的实例，第二次挂载得到
  // 的仍是那个已关闭的 client，所有订阅都会报 “already been closed”。
  // 每次 effect 执行都新建实例，cleanup 关闭自己的实例，语义最简单。
  const [client, setClient] = useState<ConvexReactClient | null>(null);

  useEffect(() => {
    const instance = new ConvexReactClient(target.url, {
      skipConvexDeploymentUrlCheck: true,
    });
    // `setAdminAuth` 是官方 dashboard 使用的内部 API（类型定义里标了
    // @internal，但浏览器运行时一直存在）。用最小结构断言而不是 any，
    // 这样以后升级 convex 时如果方法改名，TS 会在这一行提醒。
    (instance as unknown as { setAdminAuth(token: string): void }).setAdminAuth(
      target.adminKey,
    );
    setClient(instance);
    return () => {
      setClient(null);
      void instance.close();
    };
  }, [target.url, target.adminKey]);

  if (!client) return null;
  return <ConvexProvider client={client}>{children}</ConvexProvider>;
}

/**
 * 把登录失败原因转成用户能直接照做的提示。
 *
 * 以前所有失败都显示「URL 或 admin key 无效」，而最常见的真实原因是
 * 本地部署没有配置 `VULTRO_TRUST_LOCALHOST=true`，用户改 key 也改不好。
 * 这里按原因给出不同的排查方向。
 */
function failureMessage(reason: DeploymentCheckFailure, locale: Locale): string {
  switch (reason) {
    case "invalid-url":
      return translate(locale, "deployment.invalidUrl");
    case "unauthorized":
      return translate(locale, "deployment.unauthorized");
    case "unreachable":
      return translate(locale, "deployment.unreachable");
  }
}

/** 读取部署连接上下文；必须在 `DeploymentProvider` 内使用。 */
export function useDeployment(): DeploymentContextValue {
  const value = useContext(DeploymentContext);
  if (!value) {
    throw new Error("useDeployment must be used inside DeploymentProvider.");
  }
  return value;
}

/**
 * 订阅一个系统 UDF。
 *
 * 系统函数没有 codegen 产物，路径只能写成字符串。这里集中做一次类型
 * 断言，页面里就不会到处出现 `as never`；参数默认 `{}`，因为绝大多数
 * 系统 query 不需要参数。
 */
export function useSystemQuery<T>(
  path: string,
  args?: Record<string, unknown>,
): T | undefined {
  const queryArgs = useMemo(() => args ?? {}, [JSON.stringify(args ?? {})]);
  return useQuery(path as never, queryArgs as never) as T | undefined;
}
