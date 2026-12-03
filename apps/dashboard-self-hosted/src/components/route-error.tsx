import { AlertTriangle, RotateCcw } from "lucide-react";
import { Button } from "@vultro/ui/components/button";
import { errorMessage } from "@/lib/format";

/**
 * 路由错误边界。
 *
 * TanStack Router 的 `errorComponent` 接收 `error` 与 `reset`，后者只重渲染
 * 出错的路由，不需要整页刷新。admin key 失效（401 / not permitted）时
 * 额外显示「Log in again」按钮。
 */
export function RouteError({
  error,
  reset,
}: {
  // TanStack Router 把 unknown 原样传进来（可能是字符串 / 响应对象），
  // 统一交给 errorMessage 归一化，避免在这里假设一定是 Error。
  error: unknown;
  reset?: () => void;
}) {
  const message = errorMessage(error);
  const authError = /not permitted|permission|401|403/i.test(message);

  return (
    <div className="flex min-h-64 flex-col items-center justify-center gap-4 p-8 text-center">
      <AlertTriangle className="size-8 text-destructive" />
      <div className="flex flex-col gap-1">
        <h2 className="text-base font-semibold">Something went wrong</h2>
        <p className="max-w-lg text-sm text-muted-foreground">
          {authError
            ? "Your admin key may have expired, or you do not have access to this deployment."
            : "The deployment request failed. Retry, and if it keeps failing check the deployment status."}
        </p>
        <code className="mt-2 max-h-48 overflow-auto rounded-md bg-muted p-2 text-left font-mono text-xs">
          {message}
        </code>
      </div>
      <div className="flex items-center gap-2">
        {reset ? (
          <Button variant="outline" onClick={reset}>
            <RotateCcw />
            Retry
          </Button>
        ) : null}
        {authError ? (
          <Button
            onClick={() => {
              window.sessionStorage.removeItem("vultro.dashboard.adminKey");
              window.location.reload();
            }}
          >
            Log in again
          </Button>
        ) : null}
      </div>
    </div>
  );
}
