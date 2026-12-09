import { useEffect, useState } from "react";
import { Link, Outlet, useRouterState } from "@tanstack/react-router";
import { cn } from "@vultro/ui/lib/utils";
import {
  Activity,
  Braces,
  CalendarClock,
  Code2,
  Database,
  FileText,
  FolderOpen,
  History,
  Languages,
  LogOut,
  Moon,
  PanelLeftClose,
  ScrollText,
  Settings,
  Sun,
  Unplug,
} from "lucide-react";
import { useConvexConnectionState } from "convex/react";
import { Badge } from "@vultro/ui/components/badge";
import { Button } from "@vultro/ui/components/button";
import { Separator } from "@vultro/ui/components/separator";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarRail,
  SidebarTrigger,
  useSidebar,
} from "@vultro/ui/components/sidebar";
import { TooltipProvider } from "@vultro/ui/components/tooltip";
import { LanguageToggle } from "./language-toggle";
import { RunFunctionButton } from "./run-function-button";
import { ThemeToggle } from "./theme-toggle";
import { useDeployment } from "@/lib/deployment";
import { useI18n } from "@/lib/i18n";
import { useTheme } from "@/lib/theme";

/**
 * Application shell.
 *
 * Uses the official shadcn Base UI Sidebar components (`SidebarProvider` /
 * `Sidebar` / `SidebarInset` / `SidebarMenuButton`), so it comes with:
 * - desktop icon collapse (`collapsible="icon"`) and the ⌘/Ctrl+B shortcut;
 * - automatic Sheet drawer on mobile;
 * - tooltips in the collapsed state;
 * - `SidebarRail` drag / click toggling.
 *
 * Navigation order matches the official Convex dashboard: Health → Data → Schema → Functions →
 * Files → Schedules → Logs → History → Settings。
 */
const NAV_ITEMS = [
  { to: "/", labelKey: "nav.health", icon: Activity, exact: true },
  { to: "/data", labelKey: "nav.data", icon: Database },
  { to: "/schema", labelKey: "nav.schema", icon: Braces },
  { to: "/functions", labelKey: "nav.functions", icon: Code2 },
  { to: "/files", labelKey: "nav.files", icon: FolderOpen },
  {
    to: "/schedules/functions",
    match: "/schedules",
    labelKey: "nav.schedules",
    icon: CalendarClock,
  },
  { to: "/logs", labelKey: "nav.logs", icon: ScrollText },
  { to: "/history", labelKey: "nav.history", icon: History },
  { to: "/settings", labelKey: "nav.settings", icon: Settings },
] as const;

/** Whether a nav item matches the current path; both Schedules sub-routes share one entry. */
function isNavItemActive(item: (typeof NAV_ITEMS)[number], pathname: string): boolean {
  const base = "match" in item ? item.match : item.to;
  return item.to === "/"
    ? pathname === "/"
    : pathname === base || pathname.startsWith(`${base}/`);
}

function hostOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname.replace(/\/$/, "")}`;
  } catch {
    return url;
  }
}

export function AppShell() {
  const { target, permissions, disconnect } = useDeployment();
  const { t, locale, toggleLocale } = useI18n();
  const connection = useConvexConnectionState();
  const disconnected = useDisconnected(
    connection.isWebSocketConnected,
    connection.hasEverConnected,
  );
  const pathname = useRouterState({ select: (state) => state.location.pathname });

  const activeItem =
    NAV_ITEMS.find((item) => isNavItemActive(item, pathname)) ?? NAV_ITEMS[0];

  return (
    <TooltipProvider>
      <SidebarProvider className="h-dvh overflow-hidden">
        <Sidebar collapsible="icon" variant="sidebar">
          <SidebarHeader className="px-3 py-0">
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton size="sm" tooltip="Vultro" render={<Link to="/" />}>
                  {/*
                    The console marks a project with a small ink-filled rounded
                    square holding its initial, next to a normal-weight name; no
                    ASCII wordmark, no letter-spaced uppercase.
                  */}
                  <div className="grid size-6 shrink-0 place-items-center rounded-[5px] bg-ink text-[11px] font-medium text-primary-foreground">
                    V
                  </div>
                  <div className="grid min-w-0 flex-1 text-left text-sm leading-tight group-data-[collapsible=icon]:hidden">
                    <span className="truncate font-medium">Vultro</span>
                  </div>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarHeader>

          <SidebarContent>
            <SidebarGroup className="p-3">
              <SidebarGroupContent>
                <SidebarMenu className="gap-1">
                  {NAV_ITEMS.map((item) => {
                    const active = isNavItemActive(item, pathname);
                    return (
                      <SidebarMenuItem key={item.to}>
                        <SidebarMenuButton
                          isActive={active}
                          tooltip={t(item.labelKey)}
                          className="text-[13px]"
                          render={<Link to={item.to} />}
                        >
                          <item.icon />
                          <span>{t(item.labelKey)}</span>
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    );
                  })}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          </SidebarContent>

          <SidebarFooter className="p-3">
            <SidebarMenu>
              <SidebarMenuItem>
                <ThemeMenuItem />
              </SidebarMenuItem>
              <SidebarMenuItem>
                <SidebarMenuButton tooltip={t("language.toggle")} onClick={toggleLocale}>
                  <Languages />
                  <span>
                    {locale === "en" ? t("language.chinese") : t("language.english")}
                  </span>
                </SidebarMenuButton>
              </SidebarMenuItem>
              <SidebarMenuItem>
                <SidebarMenuButton tooltip={t("nav.logOut")} onClick={disconnect}>
                  <LogOut />
                  <span>{t("nav.logOut")}</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
              <div className="my-1 h-px bg-sidebar-border" />
              <SidebarMenuItem>
                <CollapseSidebarButton />
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarFooter>
          <SidebarRail />
        </Sidebar>

        <SidebarInset className="h-dvh overflow-hidden">
          <header className="flex h-14 shrink-0 items-center gap-2 border-b border-border px-4 md:hidden">
            <SidebarTrigger className="-ml-1" />
            <Separator orientation="vertical" className="mr-1 h-4" />
            <h1 className="text-sm font-semibold">{t(activeItem.labelKey)}</h1>
            <div className="ml-auto flex min-w-0 items-center gap-2">
              <span className="hidden truncate font-mono text-xs text-muted-foreground sm:inline">
                {target ? hostOf(target.url) : ""}
              </span>
              {/*
                DESIGN.md renders connection state as a 6px dot plus a word; this
                compact header still uses the legacy text markers and is listed as a
                known gap in DESIGN.md.
              */}
              <span
                aria-hidden
                className={`hidden text-xs sm:inline ${connection.isWebSocketConnected ? "text-success" : "text-warning"}`}
              >
                {connection.isWebSocketConnected ? "[ok]" : "[..]"}
              </span>
              <LanguageToggle />
              <ThemeToggle />
            </div>
          </header>
          <div className="relative min-h-0 flex-1">
            <div className="thin-scrollbar h-full overflow-y-auto">
              <Outlet />
            </div>
            {/*
              The official dashboard replaces the content area with a
              "Connection Issue" card once the WebSocket has been down long
              enough to be a real outage; the sidebar stays usable so the user
              can still switch pages or log out.
            */}
            <ConnectionIssue open={disconnected} deploymentUrl={target?.url ?? ""} />
          </div>
          <RunFunctionButton />
        </SidebarInset>
      </SidebarProvider>
    </TooltipProvider>
  );
}

/**
 * Debounce "the socket is down" into a real outage.
 *
 * `useConvexConnectionState` reports `false` for the first moment of a page load,
 * for a brief drop the client reconnects within a second, and whenever the tab
 * wakes up. Showing the panel on any of those would flash an error at every
 * reload, so it only appears once the socket has stayed down for {@link DELAY_MS}
 * — the same "two consecutive disconnected checks" rule the official dashboard
 * applies with its polling interval.
 */
const DISCONNECT_DELAY_MS = 2500;

function useDisconnected(connected: boolean, hasEverConnected: boolean): boolean {
  const [disconnected, setDisconnected] = useState(false);
  useEffect(() => {
    // Never show the panel before the first successful connection: at that point a
    // closed socket only means "the first attempt is still in flight".
    if (connected || !hasEverConnected) {
      setDisconnected(false);
      return;
    }
    const timer = window.setTimeout(() => setDisconnected(true), DISCONNECT_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [connected, hasEverConnected]);
  return disconnected;
}

/**
 * "Connection Issue" panel shown over the content area while the deployment is
 * unreachable.
 *
 * Mirrors the official dashboard: a blurred backdrop, a card with a warning icon,
 * the deployment URL the dashboard is trying to reach, and a restart hint. The
 * client keeps retrying in the background, so the panel closes by itself once the
 * socket is back — the hint at the bottom says so, so the screen does not read as
 * a dead end.
 */
function ConnectionIssue({
  open,
  deploymentUrl,
}: {
  open: boolean;
  deploymentUrl: string;
}) {
  const { t } = useI18n();
  if (!open) return null;
  return (
    <div className="absolute inset-0 z-40 flex items-center justify-center bg-background/50 p-4 backdrop-blur-xs">
      <div
        role="status"
        aria-live="polite"
        className="flex w-full max-w-md flex-col gap-2 rounded-lg border border-border bg-background p-4"
      >
        <h3 className="flex items-center gap-3 text-sm font-medium">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-warning/40 bg-warning/10 text-warning">
            <Unplug className="size-5" />
          </span>
          {t("connection.title")}
        </h3>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t("connection.checkServerBefore")}{" "}
          <code className="text-foreground">{deploymentUrl}</code>
          {t("connection.checkServerAfter")}
        </p>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t("connection.restartHint")}
        </p>
        <p className="text-[11px] text-muted-foreground">{t("connection.retrying")}</p>
      </div>
    </div>
  );
}

/**
 * Sidebar theme toggle.
 *
 * Desktop has no top header like mobile, so the theme toggle must live at the bottom of the sidebar;
 * when collapsed to icons it shows the action via tooltip. The label describes "which theme
 * clicking switches to" so users do not mistake it for the current state.
 */
function ThemeMenuItem() {
  const { resolvedTheme, toggleTheme } = useTheme();
  const { t } = useI18n();
  const dark = resolvedTheme === "dark";
  return (
    <SidebarMenuButton
      tooltip={dark ? t("theme.switchToLight") : t("theme.switchToDark")}
      onClick={toggleTheme}
    >
      {dark ? <Sun /> : <Moon />}
      <span>{dark ? t("theme.light") : t("theme.dark")}</span>
    </SidebarMenuButton>
  );
}

function CollapseSidebarButton() {
  const { toggleSidebar } = useSidebar();
  const { t } = useI18n();
  return (
    <SidebarMenuButton tooltip={t("nav.collapse")} onClick={toggleSidebar}>
      <PanelLeftClose />
      <span>{t("nav.collapse")}</span>
    </SidebarMenuButton>
  );
}

/** Shared page title area. */
export function PageHeader({
  title,
  description,
  actions,
  accessory,
  bordered = true,
  padded = true,
  dense = false,
  className,
}: {
  title: string;
  description?: string;
  actions?: React.ReactNode;
  /** Control shown next to the title (official Files / Schedules component selector). */
  accessory?: React.ReactNode;
  /** Whether to show the bottom border; the Data page title belongs to the table area and needs no divider. */
  bordered?: boolean;
  icon?: React.ComponentType<{ className?: string }>;
  /** Whether to keep the default horizontal padding; the Data page is controlled by its outer container. */
  padded?: boolean;
  /** Tighter vertical padding (the Data page toolbar sits right under the title). */
  dense?: boolean;
  /** Lets the page override other styles. */
  className?: string;
}) {
  return (
    <div
      className={cn(
        // Stack title above the toolbar on phones: a row would squeeze the title to a
        // few characters and clip the toolbar's selects. From `sm` up there is room
        // for the classic title-left / actions-right layout again.
        "flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between",
        dense ? "py-3" : "py-4",
        padded && "px-4 sm:px-6",
        bordered ? "border-b border-border" : "",
        className,
      )}
    >
      <div className="flex min-w-0 items-start gap-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h2 className="truncate text-base font-bold">{title}</h2>
          {description ? (
            <p className="text-sm text-muted-foreground">{description}</p>
          ) : null}
        </div>
        {accessory ? (
          <div className="mt-0.5 flex shrink-0 items-center gap-2">{accessory}</div>
        ) : null}
      </div>
      {/*
        `min-w-0 flex-wrap` instead of `shrink-0`: a toolbar with several selects and
        buttons (Logs, Schema) would otherwise keep its intrinsic width on phones and
        push past the viewport instead of wrapping onto a second line.
      */}
      {actions ? (
        <div className="flex w-full min-w-0 flex-wrap items-center gap-2 sm:w-auto sm:justify-end">
          {actions}
        </div>
      ) : null}
    </div>
  );
}

/** Padding convention for the page content container. */
export function PageBody({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-col gap-4 p-4 sm:p-6">{children}</div>;
}

/** Simplified empty state with icon + text. */
export function EmptyState({
  title,
  description,
  icon: Icon = FileText,
  action,
}: {
  title: string;
  description?: string;
  icon?: React.ComponentType<{ className?: string }>;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 border border-dashed border-border px-6 py-12 text-center">
      <Icon className="size-6 text-muted-foreground" />
      <p className="text-sm font-medium">{title}</p>
      {description ? (
        <p className="max-w-md text-sm text-muted-foreground">{description}</p>
      ) : null}
      {action}
    </div>
  );
}
