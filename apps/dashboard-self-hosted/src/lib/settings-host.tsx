import { createContext, useContext, type ReactNode } from "react";

/**
 * 平台能力插槽。
 *
 * 自托管 Dashboard 直接连部署，无法管理平台侧的认证 provider、自定义域名、
 * 部署备份等资源。宿主（托管控制台）可以把已经实现的页面作为 ReactNode 传进来，
 * 共享的 settings 路由只负责选页面和布局：
 * - 独立访问 dashboard-embedded.vultro.app 时没有宿主，显示部署侧只读/占位内容；
 * - 嵌入托管控制台时由宿主提供完整 UI，行为与 hosted 原页面一致。
 */
export interface DeploymentSettingsHost {
  authProviders?: ReactNode;
  customDomains?: ReactNode;
  components?: ReactNode;
  backups?: ReactNode;
  usage?: Partial<
    Record<
      "functionCalls" | "actionComputeConvexGbHours",
      {
        usage: { current_day: number; current_month: number };
      }
    >
  >;
}

const DeploymentSettingsHostContext = createContext<DeploymentSettingsHost | null>(null);

export function DeploymentSettingsHostProvider({
  value,
  children,
}: {
  value: DeploymentSettingsHost | null;
  children: ReactNode;
}) {
  return (
    <DeploymentSettingsHostContext.Provider value={value}>
      {children}
    </DeploymentSettingsHostContext.Provider>
  );
}

export function useDeploymentSettingsHost(): DeploymentSettingsHost | null {
  return useContext(DeploymentSettingsHostContext);
}
