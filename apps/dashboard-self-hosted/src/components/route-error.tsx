import { AlertTriangle, RotateCcw } from "lucide-react";
import { Button } from "@vultro/ui/components/button";
import { errorMessage } from "@/lib/format";
import { useI18n } from "@/lib/i18n";

/**
 * Route error boundary.
 *
 * TanStack Router's `errorComponent` receives `error` and `reset`; the latter re-renders only
 * the failing route without a full page reload. When the admin key is no longer valid
 * (401 / not permitted) it also shows a "Log in again" button.
 */
export function RouteError({
  error,
  reset,
}: {
  // TanStack Router passes `unknown` through (a string / response object is possible),
  // so normalise it with errorMessage rather than assuming it is an Error.
  error: unknown;
  reset?: () => void;
}) {
  const message = errorMessage(error);
  const authError = /not permitted|permission|401|403/i.test(message);
  const { t } = useI18n();

  return (
    <div className="flex min-h-64 flex-col items-center justify-center gap-4 p-8 text-center">
      <AlertTriangle className="size-8 text-destructive" />
      <div className="flex flex-col gap-1">
        <h2 className="text-base font-semibold">{t("error.title")}</h2>
        <p className="max-w-lg text-sm text-muted-foreground">
          {authError ? t("error.authDescription") : t("error.genericDescription")}
        </p>
        <code className="mt-2 max-h-48 overflow-auto rounded-md bg-muted p-2 text-left font-mono text-xs">
          {message}
        </code>
      </div>
      <div className="flex items-center gap-2">
        {reset ? (
          <Button variant="outline" onClick={reset}>
            <RotateCcw />
            {t("common.retry")}
          </Button>
        ) : null}
        {authError ? (
          <Button
            onClick={() => {
              window.sessionStorage.removeItem("vultro.dashboard.adminKey");
              window.location.reload();
            }}
          >
            {t("error.logInAgain")}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
