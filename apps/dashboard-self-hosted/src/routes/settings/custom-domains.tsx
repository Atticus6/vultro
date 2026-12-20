import { SettingsCard } from "@vultro/dashboard-ui";
import { createFileRoute } from "@tanstack/react-router";
import { useI18n } from "@/lib/i18n";
import { useDeploymentSettingsHost } from "@/lib/settings-host";

/** Settings → Custom Domains: disabled for local deployments in the official UI. */
export const Route = createFileRoute("/settings/custom-domains")({
  component: Unavailable,
});

function Unavailable() {
  const host = useDeploymentSettingsHost();
  const { t } = useI18n();
  if (host?.customDomains) return <>{host.customDomains}</>;
  return (
    <SettingsCard>
      <h3 className="text-section-title">
        {t("settings.unavailable.customDomains.title")}
      </h3>
      <p className="mt-2 text-sm text-muted-foreground">
        {t("settings.unavailable.customDomains.description")}
      </p>
    </SettingsCard>
  );
}
