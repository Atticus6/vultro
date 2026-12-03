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
 * 官方这里只有一张 Pause Deployment 卡片：当前状态、暂停后的行为说明、
 * 右上角 Pause Deployment 按钮。Vultro 保留同样的 UI；暂停行为最终由
 * 部署平台（Worker / Bun / Node 进程）执行。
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
    <section className="rounded-xl border border-border bg-card p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <h3 className="text-lg font-semibold">{t("settings.general.pauseTitle")}</h3>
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
    </section>
  );
}
