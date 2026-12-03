import { createFileRoute, Link, Outlet } from "@tanstack/react-router";
import {
  Archive,
  Boxes,
  Braces,
  FolderCog,
  ExternalLink,
  Gauge,
  Globe,
  KeyRound,
  Link as LinkIcon,
  PieChart,
  Settings,
} from "lucide-react";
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
  { to: "/settings", label: "General", icon: Settings, exact: true },
  {
    to: "/settings/environment-variables",
    label: "Environment Variables",
    icon: Braces,
  },
  { to: "/settings/usage-limits", label: "Usage Limits", icon: Gauge },
  { to: "/settings/authentication", label: "Authentication", icon: KeyRound },
  {
    to: "/settings/custom-domains",
    label: "Custom Domains",
    icon: Globe,
    disabled: true,
  },
  { to: "/settings/components", label: "Components", icon: Boxes },
  {
    to: "/settings/backup-restore",
    label: "Backup & Restore",
    icon: Archive,
    disabled: true,
  },
  { to: "/settings/integrations", label: "Integrations", icon: LinkIcon },
  {
    to: "/settings/project-settings",
    label: "Project Settings",
    icon: FolderCog,
    divider: true,
    disabled: true,
    external: true,
  },
  {
    to: "/settings/project-usage",
    label: "Project Usage",
    icon: PieChart,
    disabled: true,
    external: true,
  },
] as const;

function SettingsLayout() {
  return (
    <>
      <PageHeader icon={Settings} title="Deployment Settings" />
      <PageBody>
        <div className="grid gap-6 lg:grid-cols-[14rem_minmax(0,1fr)]">
          <nav className="flex gap-1 overflow-x-auto pb-2 lg:flex-col lg:overflow-visible lg:border-r lg:border-border lg:pr-4">
            {SETTINGS_NAV.map((item) => (
              <div key={item.to} className="contents">
                {"divider" in item && item.divider ? (
                  <div className="my-1 hidden h-px bg-border lg:block" />
                ) : null}
                {"disabled" in item && item.disabled ? (
                  <span
                    className="flex shrink-0 cursor-not-allowed items-center gap-2 rounded-md px-2.5 py-1.5 text-sm whitespace-nowrap text-muted-foreground/50"
                    title="This feature is not available in local deployments."
                  >
                    <item.icon className="size-4" />
                    {item.label}
                    {"external" in item && item.external ? (
                      <ExternalLink className="size-3.5" />
                    ) : null}
                  </span>
                ) : (
                  <Link
                    to={item.to}
                    activeOptions={{ exact: item.to === "/settings" }}
                    className="flex shrink-0 items-center gap-2 rounded-md px-2.5 py-1.5 text-sm whitespace-nowrap text-muted-foreground hover:bg-muted hover:text-foreground"
                    activeProps={{ className: "bg-muted font-medium text-foreground" }}
                  >
                    <item.icon className="size-4" />
                    {item.label}
                  </Link>
                )}
              </div>
            ))}
          </nav>
          <div className="min-w-0 max-w-[62rem]">
            <Outlet />
          </div>
        </div>
      </PageBody>
    </>
  );
}
