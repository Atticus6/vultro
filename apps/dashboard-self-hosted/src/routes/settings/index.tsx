import { SettingsCard } from "@vultro/dashboard-ui";
import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { PauseCircle } from "lucide-react";
import { Button } from "@vultro/ui/components/button";
import { setDeploymentPaused } from "@/lib/api";
import { useDeployment, useSystemQuery } from "@/lib/deployment";
import { errorMessage } from "@/lib/format";
import { useI18n } from "@/lib/i18n";

/**
 * Settings → General。
 *
 * The official UI has only a Pause Deployment card here: current state, what pausing does,
 * and a Pause Deployment button in the top right. Vultro keeps the same UI; the pause is
 * ultimately performed by the deployment platform (Worker / Bun / Node process).
 */
export const Route = createFileRoute("/settings/")({
  component: GeneralSettings,
});

function GeneralSettings() {
  const { target, permissions } = useDeployment();
  const { t } = useI18n();
  const deploymentState = useSystemQuery<{ state?: string }>(
    "_system/frontend/deploymentState:deploymentState",
  );
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const running = (deploymentState?.state ?? "running") === "running";

  async function pause() {
    setBusy(true);
    setMessage(null);
    try {
      await setDeploymentPaused(target!, true);
      setMessage(t("settings.general.pauseRequested"));
    } catch (cause) {
      setMessage(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsCard>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <h3 className="text-section-title">{t("settings.general.pauseTitle")}</h3>
        <Button
          variant="outline"
          size="sm"
          className="border-destructive/60 text-destructive hover:bg-destructive/10 hover:text-destructive"
          disabled={busy || permissions.isReadOnly || !running}
          onClick={() => void pause()}
        >
          {busy ? t("settings.general.requesting") : t("settings.general.pauseButton")}
        </Button>
      </div>
      <p className="mt-4 text-sm">
        {t("settings.general.currentlyBefore")}{" "}
        <span className="font-semibold">
          {running ? t("settings.general.running") : t("settings.general.paused")}
        </span>
        {t("settings.general.currentlyAfter")}
      </p>
      <p className="mt-4 text-sm text-muted-foreground">
        {t("settings.general.whenPaused")}
      </p>
      <ul className="mt-1 list-disc pl-6 text-sm text-muted-foreground">
        <li>{t("settings.general.effectCalls")}</li>
        <li>{t("settings.general.effectScheduled")}</li>
        <li>{t("settings.general.effectCrons")}</li>
      </ul>
      {message ? <p className="mt-4 text-xs">{message}</p> : null}
    </SettingsCard>
  );
}
