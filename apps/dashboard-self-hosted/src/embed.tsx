import { useEffect, useMemo, useState } from "react";
import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { routeTree } from "./routeTree.gen";
import { I18nProvider, type Locale } from "./lib/i18n";
import {
  DeploymentViewProvider,
  InjectedDeploymentProvider,
  type InjectedDeployment,
} from "./lib/deployment";
import {
  DeploymentSettingsHostProvider,
  type DeploymentSettingsHost,
} from "./lib/settings-host";
import type { DeploymentPermissions, DeploymentTarget } from "./lib/api";

/**
 * 嵌入式部署 Dashboard。
 *
 * 托管控制台 (apps/dashboard) 用这个组件复用自托管 Dashboard 的页面，
 * 不再维护第二套 Data / Schema / Functions / Logs 实现：
 * - 用 memory history 创建独立 Router，页面内的 Link / useSearch 不会污染宿主 URL；
 * - 宿主的语言切换通过 locale 传入，主题仍用同一套 html.dark 和设计 token；
 * - 目标 URL + admin key 由宿主注入，组件直接连部署的 HTTP + WebSocket，
 *   因此所有 useQuery 都是实时订阅。
 */
export interface DeploymentAppProps {
  target: DeploymentTarget;
  permissions?: DeploymentPermissions;
  /** 当前页面，例如 /data；对应自托管路由。 */
  path?: string;
  /** 对应的 search，例如 { table: "todos" }。 */
  search?: Record<string, string | undefined>;
  locale?: Locale;
  onDisconnect?: () => void;
  /** 页面内部跳转时通知宿主，用于同步浏览器地址。 */
  onNavigate?: (path: string, search: Record<string, string>) => void;
  settingsHost?: DeploymentSettingsHost | null;
}

function hrefOf(path: string, search: Record<string, string | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(search)) {
    if (value) params.set(key, value);
  }
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

export function DeploymentApp({
  target,
  permissions,
  path = "/",
  search = {},
  locale,
  onDisconnect,
  onNavigate,
  settingsHost,
}: DeploymentAppProps) {
  const initialHref = useMemo(() => hrefOf(path, search), []);
  const [router] = useState(() =>
    createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: [initialHref] }),
      defaultPreload: "intent",
      scrollRestoration: true,
    }),
  );
  const searchKey = JSON.stringify(search);

  useEffect(() => {
    const next = hrefOf(path, JSON.parse(searchKey) ?? {});
    if (router.state.location.href === next) return;
    void router.navigate({
      to: path as never,
      search: (JSON.parse(searchKey) ?? {}) as never,
      replace: true,
    });
  }, [router, path, searchKey]);

  useEffect(() => {
    return router.subscribe("onResolved", (event) => {
      const location = event.toLocation;
      onNavigate?.(
        location.pathname,
        Object.fromEntries(new URLSearchParams(location.searchStr)),
      );
    });
  }, [router, onNavigate]);

  const injected = useMemo<InjectedDeployment>(
    () => ({ target, permissions, onDisconnect }),
    [target, permissions, onDisconnect],
  );

  return (
    <I18nProvider locale={locale}>
      <DeploymentViewProvider embedded>
        <InjectedDeploymentProvider value={injected}>
          <DeploymentSettingsHostProvider value={settingsHost ?? null}>
            <RouterProvider router={router} />
          </DeploymentSettingsHostProvider>
        </InjectedDeploymentProvider>
      </DeploymentViewProvider>
    </I18nProvider>
  );
}
