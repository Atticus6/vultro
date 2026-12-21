import { createRootRoute, Link } from "@tanstack/react-router";
import { Loader2 } from "lucide-react";
import { Button } from "@vultro/ui/components/button";
import { AppShell } from "@/components/app-shell";
import { LoginPage } from "@/components/login";
import { RouteError } from "@/components/route-error";
import {
  DeploymentProvider,
  useDeployment,
  useInjectedDeployment,
} from "@/lib/deployment";
import { useI18n } from "@/lib/i18n";
import { ThemeProvider } from "@/lib/theme";

/**
 * Root route.
 *
 * It does three things at once:
 * - theme (next-themes);
 * - deployment connection (DeploymentProvider);
 * - login gate: shows the login page when disconnected and renders the sidebar and child routes only after connecting.
 *
 * The gate lives on the root route rather than on every page so child routes only
 * render once `ConvexProvider` is mounted and admin auth is set.
 */
export const Route = createRootRoute({
  component: RootComponent,
  errorComponent: ({ error, reset }) => <RouteError error={error} reset={reset} />,
  notFoundComponent: NotFound,
});

function RootComponent() {
  const injected = useInjectedDeployment();
  return (
    <ThemeProvider>
      <DeploymentProvider
        initialTarget={injected?.target}
        initialPermissions={injected?.permissions}
        onDisconnect={injected?.onDisconnect}
      >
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
      <div className="bg-background text-muted-foreground flex min-h-dvh items-center justify-center gap-2 text-sm">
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
    <div className="bg-background flex min-h-dvh items-center justify-center">
      <div className="flex items-center gap-3 text-sm">
        <h2 className="text-[2.375rem] leading-[1.5] font-bold">404</h2>
        <span className="bg-border h-8 w-px" />
        <p className="text-muted-foreground">{t("root.notFound")}</p>
        <Button variant="link" render={<Link to="/" />}>
          {t("root.goHome")}
        </Button>
      </div>
    </div>
  );
}
