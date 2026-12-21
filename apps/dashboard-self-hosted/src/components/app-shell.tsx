import { useEffect, useState } from "react";
import { Link, Outlet, useRouterState } from "@tanstack/react-router";
import {
  Activity,
  Braces,
  CalendarClock,
  Code2,
  Database,
  FolderOpen,
  History,
  Languages,
  LogOut,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  ScrollText,
  Settings,
  Sun,
  Unplug,
} from "lucide-react";
import { useConvexConnectionState } from "convex/react";
import { ProductMark } from "@vultro/dashboard-ui";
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
import { AgentApproval } from "./agent-approval";
import { LanguageToggle } from "./language-toggle";
import { RunFunctionButton } from "./run-function-button";
import { ThemeToggle } from "./theme-toggle";
import { useDeployment, useDeploymentView } from "@/lib/deployment";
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

/**
 * Below this width the expanded sidebar (16rem) leaves too little room for the
 * data tables, so it folds to the icon rail. Change the query to move the point
 * where that happens.
 */
const SIDEBAR_AUTO_COLLAPSE_QUERY = "(max-width: 1023px)";

/**
 * Sidebar open state that follows the window width.
 *
 * Crossing the breakpoint collapses (narrower) or expands (wider). A manual
 * toggle after a crossing is kept until the next one, so someone can still
 * expand the rail at 900px without it snapping back on every resize event.
 */
function useAutoCollapsedSidebar() {
  const [open, setOpen] = useState(
    () => !window.matchMedia(SIDEBAR_AUTO_COLLAPSE_QUERY).matches,
  );

  useEffect(() => {
    const query = window.matchMedia(SIDEBAR_AUTO_COLLAPSE_QUERY);
    const sync = () => setOpen(!query.matches);
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  return [open, setOpen] as const;
}

export function AppShell() {
  const { target, permissions, disconnect } = useDeployment();
  const embedded = useDeploymentView();
  const { t, locale, toggleLocale } = useI18n();
  const connection = useConvexConnectionState();
  const disconnected = useDisconnected(
    connection.isWebSocketConnected,
    connection.hasEverConnected,
  );
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  // Fold to the icon rail when the window is too narrow for labels plus content.
  const [sidebarOpen, setSidebarOpen] = useAutoCollapsedSidebar();

  const activeItem =
    NAV_ITEMS.find((item) => isNavItemActive(item, pathname)) ?? NAV_ITEMS[0];

  // 宿主 Dashboard 的内容区：不渲染自托管的 Sidebar / 顶栏，只保留页面和浮层。
  if (embedded) {
    return (
      <div
        className="relative h-full min-h-0"
        data-convex-connected={connection.isWebSocketConnected ? "true" : "false"}
      >
        <Outlet />
        <ConnectionIssue open={disconnected} deploymentUrl={target?.url ?? ""} />
        <RunFunctionButton />
        <AgentApproval />
      </div>
    );
  }

  return (
    <SidebarProvider
      className="h-dvh overflow-hidden"
      open={sidebarOpen}
      onOpenChange={setSidebarOpen}
    >
      <Sidebar collapsible="icon" variant="sidebar">
        <SidebarHeader className="px-3 py-0 group-data-[collapsible=icon]:px-2">
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                size="sm"
                // The rail is 48px and the button 32px: 8px side padding centers it, and the
                // 24px logo is centered in the button instead of leaving it 8px in.
                className="group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:p-0!"
                tooltip="Vultro"
                render={<Link to="/" />}
              >
                {/*
                    The console marks a project with a small ink-filled rounded
                    square holding its initial, next to a normal-weight name; no
                    ASCII wordmark, no letter-spaced uppercase.
                  */}
                <ProductMark />
                <div className="grid min-w-0 flex-1 text-left text-sm leading-tight group-data-[collapsible=icon]:hidden">
                  <span className="truncate font-medium">Vultro</span>
                </div>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarHeader>

        <SidebarContent>
          <SidebarGroup className="p-3 group-data-[collapsible=icon]:px-2">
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

        <SidebarFooter className="p-3 group-data-[collapsible=icon]:px-2">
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
            <div className="bg-sidebar-border my-1 h-px" />
            <SidebarMenuItem>
              <CollapseSidebarButton />
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarFooter>
        <SidebarRail />
      </Sidebar>

      <SidebarInset className="h-dvh overflow-hidden">
        <header className="border-border flex h-14 shrink-0 items-center gap-2 border-b px-4 md:hidden">
          <SidebarTrigger className="-ml-1" />
          <Separator orientation="vertical" className="mr-1 h-4" />
          <h1 className="text-sm font-semibold">{t(activeItem.labelKey)}</h1>
          <div className="ml-auto flex min-w-0 items-center gap-2">
            <span className="text-muted-foreground hidden truncate font-mono text-xs sm:inline">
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
        {/* Agent steps marked data-agent-confirm wait for a person here. */}
        <AgentApproval />
      </SidebarInset>
    </SidebarProvider>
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
    if (connected) {
      setDisconnected(false);
      return;
    }
    // 首次连接可能只是慢；但一直连不上也要最终显示故障，而不是永久空白。
    const delay = hasEverConnected ? DISCONNECT_DELAY_MS : 8_000;
    const timer = window.setTimeout(() => setDisconnected(true), delay);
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
    <div className="bg-background/50 absolute inset-0 z-40 flex items-center justify-center p-4 backdrop-blur-xs">
      <div
        role="status"
        aria-live="polite"
        className="border-border bg-background flex w-full max-w-md flex-col gap-2 rounded-lg border p-4"
      >
        <h3 className="flex items-center gap-3 text-sm font-medium">
          <span className="border-warning/40 bg-warning/10 text-warning flex size-10 shrink-0 items-center justify-center rounded-lg border">
            <Unplug className="size-5" />
          </span>
          {t("connection.title")}
        </h3>
        <p className="text-muted-foreground text-xs leading-relaxed">
          {t("connection.checkServerBefore")}{" "}
          <code className="text-foreground">{deploymentUrl}</code>
          {t("connection.checkServerAfter")}
        </p>
        <p className="text-muted-foreground text-xs leading-relaxed">
          {t("connection.restartHint")}
        </p>
        <p className="text-muted-foreground text-[11px]">{t("connection.retrying")}</p>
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
  const { toggleSidebar, state } = useSidebar();
  const { t } = useI18n();
  // The rail toggle also runs automatically when the window narrows, so the
  // label and icon follow the current state instead of always saying "collapse".
  const collapsed = state === "collapsed";
  return (
    <SidebarMenuButton
      tooltip={t(collapsed ? "nav.expand" : "nav.collapse")}
      onClick={toggleSidebar}
    >
      {collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
      <span>{t(collapsed ? "nav.expand" : "nav.collapse")}</span>
    </SidebarMenuButton>
  );
}

/** 两个 dashboard 共用同一套页面结构组件。 */
export { PageHeader, PageBody, EmptyState } from "@vultro/dashboard-ui";
