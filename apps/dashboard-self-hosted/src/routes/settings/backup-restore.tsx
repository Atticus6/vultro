import { SettingsCard } from "@vultro/dashboard-ui";
import { createFileRoute } from "@tanstack/react-router";
import { useI18n } from "@/lib/i18n";
import { useDeploymentSettingsHost } from "@/lib/settings-host";

/** Settings → Backup & Restore: disabled for local deployments in the official UI. */
export const Route = createFileRoute("/settings/backup-restore")({
  component: Unavailable,
});

function Unavailable() {
  const host = useDeploymentSettingsHost();
  const { t } = useI18n();
  if (host?.backups) return <>{host.backups}</>;
  return (
    <SettingsCard>
      <h3 className="text-section-title">
        {t("settings.unavailable.backupRestore.title")}
      </h3>
      <p className="text-muted-foreground mt-2 text-sm">
        {t("settings.unavailable.backupRestore.description")}
      </p>
    </SettingsCard>
  );
}
