import { SettingsCard } from "@vultro/dashboard-ui";
import { createFileRoute } from "@tanstack/react-router";
import { ExternalLink } from "lucide-react";
import { useSystemQuery } from "@/lib/deployment";
import { useI18n } from "@/lib/i18n";
import { useDeploymentSettingsHost } from "@/lib/settings-host";

/**
 * Settings → Authentication。
 *
 * Official card: Authentication Configuration + centred no-provider copy +
 * Learn more about authentication。
 */
export const Route = createFileRoute("/settings/authentication")({
  component: AuthenticationSettings,
});

function AuthenticationSettings() {
  const host = useDeploymentSettingsHost();
  const { t } = useI18n();
  const providers = useSystemQuery<unknown[]>(
    "_system/frontend/listAuthProviders:default",
  );

  if (host?.authProviders) return <>{host.authProviders}</>;

  return (
    <SettingsCard>
      <h3 className="text-section-title">{t("settings.auth.title")}</h3>
      <div className="mt-4 flex flex-col items-center gap-2 py-8 text-center">
        {providers && providers.length > 0 ? (
          providers.map((provider, index) => (
            <div
              key={index}
              className="border-border w-full rounded-lg border p-2 font-mono text-xs"
            >
              {JSON.stringify(provider)}
            </div>
          ))
        ) : (
          <p className="text-muted-foreground text-sm">{t("settings.auth.empty")}</p>
        )}
        <a
          href="https://docs.convex.dev/auth"
          target="_blank"
          rel="noreferrer"
          className="text-primary inline-flex items-center gap-1 text-sm underline-offset-4 hover:underline"
        >
          {t("settings.auth.learnMore")}
          <ExternalLink className="size-3.5" />
        </a>
      </div>
    </SettingsCard>
  );
}
