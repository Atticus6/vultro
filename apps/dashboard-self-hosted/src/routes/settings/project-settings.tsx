import { SettingsCard } from "@vultro/dashboard-ui";
import { createFileRoute } from "@tanstack/react-router";
import { useI18n } from "@/lib/i18n";

/** Settings → Project Settings: disabled for local deployments in the official UI (external link). */
export const Route = createFileRoute("/settings/project-settings")({
  component: Unavailable,
});

function Unavailable() {
  const { t } = useI18n();
  return (
    <SettingsCard>
      <h3 className="text-section-title">
        {t("settings.unavailable.projectSettings.title")}
      </h3>
      <p className="text-muted-foreground mt-2 text-sm">
        {t("settings.unavailable.projectSettings.description")}
      </p>
    </SettingsCard>
  );
}
