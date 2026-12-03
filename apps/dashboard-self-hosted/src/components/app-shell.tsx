import { Link, Outlet, useRouterState } from "@tanstack/react-router";
import {
  Activity,
  Braces,
  CalendarClock,
  Code2,
  Database,
  FileText,
  FolderOpen,
  History,
  LogOut,
  PanelLeftClose,
  ScrollText,
  Settings,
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
import { RunFunctionButton } from "./run-function-button";
import { ThemeToggle } from "./theme-toggle";
import { useDeployment } from "@/lib/deployment";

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
  { to: "/", label: "Health", icon: Activity, exact: true },
  { to: "/data", label: "Data", icon: Database },
  { to: "/schema", label: "Schema", icon: Braces },
  { to: "/functions", label: "Functions", icon: Code2 },
  { to: "/files", label: "Files", icon: FolderOpen },
  { to: "/schedules", label: "Schedules", icon: CalendarClock },
  { to: "/logs", label: "Logs", icon: ScrollText },
  { to: "/history", label: "History", icon: History },
  { to: "/settings", label: "Settings", icon: Settings },
] as const;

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
  const connection = useConvexConnectionState();
  const pathname = useRouterState({ select: (state) => state.location.pathname });

  const activeItem =
    NAV_ITEMS.find((item) =>
      item.to === "/"
        ? pathname === "/"
        : pathname === item.to || pathname.startsWith(`${item.to}/`),
    ) ?? NAV_ITEMS[0];

  return (
    <TooltipProvider>
      <SidebarProvider className="h-dvh overflow-hidden">
        <Sidebar collapsible="icon" variant="inset">
          <SidebarHeader>
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton size="lg" tooltip="Vultro" render={<Link to="/" />}>
                  <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary text-sm font-bold text-primary-foreground">
                    V
                  </div>
                  <div className="grid min-w-0 flex-1 text-left text-sm leading-tight group-data-[collapsible=icon]:hidden">
                    <span className="truncate font-semibold">Vultro</span>
                    <span className="truncate text-xs text-muted-foreground">
                      {target?.name || (target ? hostOf(target.url) : "")}
                    </span>
                  </div>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarHeader>

          <SidebarContent>
            <SidebarGroup>
              <SidebarGroupLabel>Deployment</SidebarGroupLabel>
              <SidebarGroupContent>
                <SidebarMenu>
                  {NAV_ITEMS.map((item) => {
                    const active =
                      item.to === "/"
                        ? pathname === "/"
                        : pathname === item.to || pathname.startsWith(`${item.to}/`);
                    return (
                      <SidebarMenuItem key={item.to}>
                        <SidebarMenuButton
                          isActive={active}
                          tooltip={item.label}
                          render={<Link to={item.to} />}
                        >
                          <item.icon />
                          <span>{item.label}</span>
                        </SidebarMenuButton>
                      </SidebarMenuItem>
                    );
                  })}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          </SidebarContent>

          <SidebarFooter>
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton tooltip="断开连接" onClick={() => disconnect()}>
                  <LogOut />
                  <span>断开连接</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
            <div className="flex items-center gap-2 px-1 group-data-[collapsible=icon]:hidden">
              <span
                aria-hidden
                className={`size-2 shrink-0 rounded-full ${connection.isWebSocketConnected ? "bg-emerald-500" : "bg-amber-500"}`}
              />
              <span className="truncate text-xs text-muted-foreground">
                {connection.isWebSocketConnected ? "实时连接正常" : "正在重连…"}
              </span>
              {permissions.isReadOnly ? (
                <Badge variant="outline" className="ml-auto">
                  只读
                </Badge>
              ) : null}
            </div>
          </SidebarFooter>
          <SidebarRail />
        </Sidebar>

        <SidebarInset className="h-dvh overflow-hidden">
          <header className="flex h-14 shrink-0 items-center gap-2 border-b border-border px-4">
            <SidebarTrigger className="-ml-1" />
            <Separator orientation="vertical" className="mr-1 h-4" />
            <h1 className="text-sm font-semibold">{activeItem.label}</h1>
            <div className="ml-auto flex min-w-0 items-center gap-2">
              <span className="hidden truncate font-mono text-xs text-muted-foreground sm:inline">
                {target ? hostOf(target.url) : ""}
              </span>
              <span
                aria-hidden
                className={`hidden size-2 shrink-0 rounded-full sm:inline-block ${connection.isWebSocketConnected ? "bg-emerald-500" : "bg-amber-500"}`}
              />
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

function CollapseSidebarButton() {
  const { toggleSidebar } = useSidebar();
  return (
    <SidebarMenuButton tooltip="Collapse" onClick={toggleSidebar}>
      <PanelLeftClose />
      <span>Collapse</span>
    </SidebarMenuButton>
  );
}

/** 页面统一的标题区。 */
export function PageHeader({
  title,
  description,
  actions,
  icon: Icon,
}: {
  title: string;
  description?: string;
  actions?: React.ReactNode;
  icon?: React.ComponentType<{ className?: string }>;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-4 py-4 sm:px-6">
      <div className="flex min-w-0 items-start gap-3">
        {Icon ? (
          <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
            <Icon className="size-4" />
          </div>
        ) : null}
        <div className="flex min-w-0 flex-col gap-0.5">
          <h2 className="truncate text-base font-semibold">{title}</h2>
          {description ? (
            <p className="text-sm text-muted-foreground">{description}</p>
          ) : null}
        </div>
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
    <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border px-6 py-12 text-center">
      <Icon className="size-6 text-muted-foreground" />
      <p className="text-sm font-medium">{title}</p>
      {description ? (
        <p className="max-w-md text-sm text-muted-foreground">{description}</p>
      ) : null}
      {action}
    </div>
  );
}
