import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { PauseCircle } from "lucide-react";
import { Button } from "@vultro/ui/components/button";
import { setDeploymentPaused } from "@/lib/api";
import { useDeployment, useSystemQuery } from "@/lib/deployment";
import { errorMessage } from "@/lib/format";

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
      setMessage("Pause requested. The deployment platform will stop the backend.");
    } catch (cause) {
      setMessage(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rounded-xl border border-border bg-card p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <h3 className="text-lg font-semibold">Pause Deployment</h3>
        <Button
          variant="outline"
          size="sm"
          className="border-destructive/60 text-destructive hover:bg-destructive/10 hover:text-destructive"
          disabled={busy || permissions.isReadOnly || !running}
          onClick={() => void pause()}
        >
          {busy ? "Requesting…" : "Pause Deployment"}
        </Button>
      </div>
      <p className="mt-4 text-sm">
        This deployment is currently{" "}
        <span className="font-semibold">{running ? "running" : "paused"}</span>.
      </p>
      <p className="mt-4 text-sm text-muted-foreground">When a deployment is paused:</p>
      <ul className="mt-1 list-disc pl-6 text-sm text-muted-foreground">
        <li>New function calls will return an error.</li>
        <li>Scheduled jobs will queue and run when the deployment is resumed.</li>
        <li>Cron jobs will be skipped.</li>
      </ul>
      {message ? <p className="mt-4 text-xs">{message}</p> : null}
    </section>
  );
}
