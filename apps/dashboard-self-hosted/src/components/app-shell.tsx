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
 * 应用外壳。
 *
 * 使用 shadcn 官方的 Base UI Sidebar 组件（`SidebarProvider` /
 * `Sidebar` / `SidebarInset` / `SidebarMenuButton`），因此自带：
 * - 桌面端 icon 收起（`collapsible="icon"`）与 ⌘/Ctrl+B 快捷键；
 * - 移动端自动切换成 Sheet 抽屉；
 * - 收起状态下的 Tooltip；
 * - `SidebarRail` 拖拽 / 点击切换。
 *
 * 导航顺序对齐官方 Convex dashboard：Health → Data → Schema → Functions →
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

/** 判断导航项是否命中当前路径；Schedules 的两个子路由共享一个入口。 */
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
                    DESIGN.md 的字标是 block-pixel ASCII；在 dashboard 这种
                    小尺寸导航里退化为「方括号 + 等宽大写」，保持同一套
                    「终端提示符」气质，又不需要引入图片或字体资源。
                  */}
                  <div className="grid size-6 shrink-0 place-items-center text-xs font-bold">
                    [v]
                  </div>
                  <div className="grid min-w-0 flex-1 text-left text-sm leading-tight group-data-[collapsible=icon]:hidden">
                    <span className="truncate font-bold tracking-[0.18em]">VULTRO</span>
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
              {/* 连接状态用文本标记而不是彩色圆点：DESIGN.md 不允许装饰性色块。 */}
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
          <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto">
            <Outlet />
          </div>
          <RunFunctionButton />
        </SidebarInset>
      </SidebarProvider>
    </TooltipProvider>
  );
}

/**
 * 侧边栏主题切换。
 *
 * 桌面端没有移动端那条顶部 header，因此主题切换必须放在侧边栏底部；
 * 收起成 icon 时通过 tooltip 展示当前动作。按钮文案描述“点击后会切换到
 * 哪个主题”，避免用户误以为它显示的是当前状态。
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

/** 页面统一的标题区。 */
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
  /** 紧跟标题显示的控件（官方 Files / Schedules 的组件选择器）。 */
  accessory?: React.ReactNode;
  /** 是否显示底部边框；Data 页的标题属于表格内容区，不需要分隔线。 */
  bordered?: boolean;
  icon?: React.ComponentType<{ className?: string }>;
  /** 是否保留默认左右内边距；Data 页由外层容器统一控制。 */
  padded?: boolean;
  /** 更紧凑的上下内边距（Data 页的工具栏紧贴标题）。 */
  dense?: boolean;
  /** 允许页面覆盖其它样式。 */
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-start justify-between gap-3",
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
      {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
    </div>
  );
}

/** 页面内容容器的内边距约定。 */
export function PageBody({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-col gap-4 p-4 sm:p-6">{children}</div>;
}

/** 图标 + 文本的简化空状态。 */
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
