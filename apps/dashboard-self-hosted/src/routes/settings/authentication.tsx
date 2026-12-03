import { createFileRoute } from "@tanstack/react-router";
import { ShieldCheck } from "lucide-react";
import { Alert, AlertDescription } from "@vultro/ui/components/alert";
import { EmptyState } from "@/components/app-shell";
import { useSystemQuery } from "@/lib/deployment";

/**
 * Settings → Authentication。
 *
 * Convex 的 auth providers 配置存在 Convex Cloud；自托管 Vultro 通过
 * `ctx.auth.getUserIdentity()` 读取平台注入的身份（JWT issuer / JWKS 由
 * 部署环境配置），没有 cloud dashboard 的 OAuth 管理界面。这里展示后端
 * 报告的空列表，并解释身份校验发生在请求进入函数之前。
 */
export const Route = createFileRoute("/settings/authentication")({
  component: AuthenticationSettings,
});

function AuthenticationSettings() {
  const providers = useSystemQuery<unknown[]>(
    "_system/frontend/listAuthProviders:default",
  );

  return (
    <div className="flex flex-col gap-4">
      <Alert>
        <ShieldCheck className="size-4" />
        <AlertDescription>
          身份由部署平台验签后通过 <code>ctx.auth.getUserIdentity()</code>{" "}
          注入函数。不要在业务代码里信任未验签的 JWT；自托管 Vultro 不提供 OAuth provider
          的云端管理。
        </AlertDescription>
      </Alert>

      {providers && providers.length > 0 ? (
        <ul className="flex flex-col gap-2">
          {providers.map((provider, index) => (
            <li
              key={index}
              className="rounded-lg border border-border bg-card p-3 font-mono text-xs"
            >
              {JSON.stringify(provider)}
            </li>
          ))}
        </ul>
      ) : (
        <EmptyState
          icon={ShieldCheck}
          title="没有配置 auth provider"
          description="自托管部署的身份配置在平台侧（JWT issuer / JWKS），不会出现在 dashboard 的 provider 列表中。"
        />
      )}
    </div>
  );
}
