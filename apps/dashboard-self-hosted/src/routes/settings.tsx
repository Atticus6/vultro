import { createFileRoute, Link, Outlet } from "@tanstack/react-router";
import { Settings } from "lucide-react";
import { PageBody, PageHeader } from "@/components/app-shell";

/**
 * Settings 布局。
 *
 * 与官方 dashboard 一样，设置页是二级导航：General / Environment /
 * Components / Authentication / Integrations / Usage Limits。子页共享
 * 同一套页头和导航，避免每个页面重复渲染。
 */
export const Route = createFileRoute("/settings")({
  component: SettingsLayout,
});

const SETTINGS_NAV = [
  { to: "/settings", label: "General", exact: true },
  { to: "/settings/environment-variables", label: "Environment Variables" },
  { to: "/settings/usage-limits", label: "Usage Limits" },
  { to: "/settings/authentication", label: "Authentication" },
  { to: "/settings/custom-domains", label: "Custom Domains" },
  { to: "/settings/components", label: "Components" },
  { to: "/settings/backup-restore", label: "Backup & Restore" },
  { to: "/settings/integrations", label: "Integrations" },
  { to: "/settings/project-settings", label: "Project Settings" },
  { to: "/settings/project-usage", label: "Project Usage" },
] as const;

function SettingsLayout() {
  return (
    <>
      <PageHeader
        icon={Settings}
        title="Settings"
        description="部署信息、组件与用量配置"
      />
      <PageBody>
        <div className="grid gap-6 lg:grid-cols-[14rem_minmax(0,1fr)]">
          <nav className="flex gap-1 overflow-x-auto pb-2 lg:flex-col lg:overflow-visible lg:border-r lg:border-border lg:pr-4">
            {SETTINGS_NAV.map((item) => (
              <Link
                key={item.to}
                to={item.to}
                activeOptions={{ exact: item.to === "/settings" }}
                className="shrink-0 rounded-md px-2.5 py-1.5 text-sm whitespace-nowrap text-muted-foreground hover:bg-muted hover:text-foreground"
                activeProps={{ className: "bg-muted font-medium text-foreground" }}
              >
                {item.label}
              </Link>
            ))}
          </nav>
          <div className="min-w-0">
            <Outlet />
          </div>
        </div>
      </PageBody>
    </>
  );
}
