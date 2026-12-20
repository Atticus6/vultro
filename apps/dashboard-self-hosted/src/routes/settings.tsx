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
import { useI18n } from "@/lib/i18n";
import { useDeploymentView } from "@/lib/deployment";

/**
 * Settings layout.
 *
 * Like the official dashboard, settings use secondary navigation: General / Environment /
 * Components / Authentication / Integrations / Usage Limits. Sub-pages share the same
 * page header and navigation so each page does not re-render them.
 */
export const Route = createFileRoute("/settings")({
  component: SettingsLayout,
});

const SETTINGS_NAV = [
  { to: "/settings", labelKey: "settings.nav.general", icon: Settings, exact: true },
  {
    to: "/settings/environment-variables",
    labelKey: "settings.nav.environmentVariables",
    icon: Braces,
  },
  {
    to: "/settings/usage-limits",
    labelKey: "settings.nav.usageLimits",
    icon: Gauge,
  },
  {
    to: "/settings/authentication",
    labelKey: "settings.nav.authentication",
    icon: KeyRound,
  },
  {
    to: "/settings/custom-domains",
    labelKey: "settings.nav.customDomains",
    icon: Globe,
    disabled: true,
  },
  { to: "/settings/components", labelKey: "settings.nav.components", icon: Boxes },
  {
    to: "/settings/backup-restore",
    labelKey: "settings.nav.backupRestore",
    icon: Archive,
    disabled: true,
  },
  {
    to: "/settings/integrations",
    labelKey: "settings.nav.integrations",
    icon: LinkIcon,
  },
  {
    to: "/settings/project-settings",
    labelKey: "settings.nav.projectSettings",
    icon: FolderCog,
    divider: true,
    disabled: true,
    external: true,
  },
  {
    to: "/settings/project-usage",
    labelKey: "settings.nav.projectUsage",
    icon: PieChart,
    disabled: true,
    external: true,
  },
] as const;

function SettingsLayout() {
  const { t } = useI18n();
  const embedded = useDeploymentView();

  // 嵌入托管控制台时，左侧设置导航由宿主提供；这里只保留标题和子页面。
  if (embedded) {
    return (
      <>
        <PageHeader icon={Settings} title={t("settings.title")} />
        <PageBody>
          <div className="max-w-[62rem]">
            <Outlet />
          </div>
        </PageBody>
      </>
    );
  }

  return (
    <>
      <PageHeader icon={Settings} title={t("settings.title")} />
      <PageBody>
        <div className="grid gap-6 lg:grid-cols-[14rem_minmax(0,1fr)]">
          {/*
            Phone / tablet: the items wrap onto a few lines instead of sitting in a
            horizontally scrolling strip whose last entries stay invisible.
          */}
          <nav className="flex flex-wrap gap-1 pb-2 lg:flex-col lg:flex-nowrap lg:border-r lg:border-border lg:pr-4">
            {SETTINGS_NAV.map((item) => (
              <div key={item.to} className="contents">
                {"divider" in item && item.divider ? (
                  <div className="my-1 hidden h-px bg-border lg:block" />
                ) : null}
                {"disabled" in item && item.disabled ? (
                  <span
                    className="flex shrink-0 cursor-not-allowed items-center gap-2 rounded-md px-2.5 py-1.5 text-sm whitespace-nowrap text-muted-foreground/50"
                    title={t("settings.unavailableLocal")}
                  >
                    <item.icon className="size-4" />
                    {t(item.labelKey)}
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
                    {t(item.labelKey)}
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
