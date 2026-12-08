import { createRootRoute, Link } from "@tanstack/react-router";
import { Loader2 } from "lucide-react";
import { Button } from "@vultro/ui/components/button";
import { AppShell } from "@/components/app-shell";
import { LoginPage } from "@/components/login";
import { RouteError } from "@/components/route-error";
import { DeploymentProvider, useDeployment } from "@/lib/deployment";
import { useI18n } from "@/lib/i18n";
import { ThemeProvider } from "@/lib/theme";

/**
 * 根路由。
 *
 * 这里同时承担三件事：
 * - 主题（next-themes）；
 * - 部署连接（DeploymentProvider）；
 * - 登录门禁：未连接时显示登录页，连接成功后才渲染侧边栏和子路由。
 *
 * 把门禁放在根路由而不是每个页面，保证所有子路由都只会在
 * `ConvexProvider` 已挂载、admin auth 已设置的情况下渲染。
 */
export const Route = createRootRoute({
  component: RootComponent,
  errorComponent: ({ error, reset }) => <RouteError error={error} reset={reset} />,
  notFoundComponent: NotFound,
});

function RootComponent() {
  return (
    <ThemeProvider>
      <DeploymentProvider>
        <RootGate />
      </DeploymentProvider>
    </ThemeProvider>
  );
}

function RootGate() {
  const { status, target } = useDeployment();
  const { t } = useI18n();

  if (status === "checking") {
    return (
      <div className="flex min-h-dvh items-center justify-center gap-2 bg-background text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        {t("root.connecting")}
      </div>
    );
  }

  if (!target) return <LoginPage />;
  return <AppShell />;
}

function NotFound() {
  const { t } = useI18n();
  return (
    <div className="flex min-h-dvh items-center justify-center bg-background">
      <div className="flex items-center gap-3 text-sm">
        <h2 className="text-[2.375rem] leading-[1.5] font-bold">404</h2>
        <span className="h-8 w-px bg-border" />
        <p className="text-muted-foreground">{t("root.notFound")}</p>
        <Button variant="link" nativeButton={false} render={<Link to="/" />}>
          {t("root.goHome")}
        </Button>
      </div>
    </div>
  );
}
