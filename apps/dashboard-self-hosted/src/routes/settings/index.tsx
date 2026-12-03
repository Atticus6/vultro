import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { Info, PauseCircle } from "lucide-react";
import { Alert, AlertDescription } from "@vultro/ui/components/alert";
import { Badge } from "@vultro/ui/components/badge";
import { Button } from "@vultro/ui/components/button";
import { useDeployment, useSystemQuery } from "@/lib/deployment";
import { setDeploymentPaused } from "@/lib/api";
import { errorMessage, formatTimestamp } from "@/lib/format";
import type { ProjectSettings } from "@/lib/system-types";

/**
 * Settings → General。
 *
 * 展示项目名、部署 URL、创建时间、当前版本与运行状态。自托管 Vultro
 * 没有 Convex Cloud 的计费 / 团队后端，因此这里不显示 plan、billing
 * 等字段，而是明确说明能力边界。
 */
export const Route = createFileRoute("/settings/")({
  component: GeneralSettings,
});

function GeneralSettings() {
  const { target, permissions } = useDeployment();
  const [pauseBusy, setPauseBusy] = useState(false);
  const [pauseMessage, setPauseMessage] = useState<string | null>(null);
  const project = useSystemQuery<ProjectSettings>(
    "_system/frontend/projectSettings:default",
  );
  const version = useSystemQuery<string>("_system/frontend/getVersion:default");
  const deploymentState = useSystemQuery<{ state?: string }>(
    "_system/frontend/deploymentState:deploymentState",
  );
  const backendState = useSystemQuery<{ system?: string; usage_limit?: string }>(
    "_system/frontend/backendState:backendState",
  );

  return (
    <div className="flex flex-col gap-4">
      <section className="rounded-xl border border-border bg-card p-4">
        <h3 className="mb-3 text-sm font-semibold">Deployment</h3>
        <dl className="grid gap-3 text-sm sm:grid-cols-2">
          <InfoRow label="Name" value={project?.name ?? "—"} />
          <InfoRow label="Type" value={project?.deploymentType ?? "self-hosted"} />
          <InfoRow label="URL" value={project?.deploymentUrl ?? "—"} mono />
          <InfoRow label="Version" value={version ?? "—"} mono />
          <InfoRow label="Team" value={project?.team?.name ?? "—"} />
          <InfoRow label="Project" value={project?.project?.name ?? "—"} />
          <InfoRow
            label="Created"
            value={project?.createdAt ? formatTimestamp(project.createdAt) : "—"}
          />
          <InfoRow
            label="Updated"
            value={project?.updatedAt ? formatTimestamp(project.updatedAt) : "—"}
          />
        </dl>
        <div className="mt-3 flex flex-wrap gap-1">
          <Badge variant="secondary">
            {deploymentState?.state ?? backendState?.system ?? "running"}
          </Badge>
          {backendState?.usage_limit ? (
            <Badge variant="outline">usage limit: {backendState.usage_limit}</Badge>
          ) : null}
        </div>
      </section>

      <section
        id="pause-deployment"
        className="rounded-xl border border-border bg-card p-4"
      >
        <h3 className="mb-1 flex items-center gap-2 text-sm font-semibold">
          <PauseCircle className="size-4 text-muted-foreground" />
          Pause deployment
        </h3>
        <p className="text-sm text-muted-foreground">
          进程的生命周期最终由部署平台（Cloudflare / Bun / Node）管理。Vultro 保留了官方
          dashboard 的 Pause / Unpause 兼容端点，但当前核心不会持久化
          暂停状态，也不会因此拒绝后续函数调用；需要真正停服时请停止进程或 Worker。
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={pauseBusy || permissions.isReadOnly}
            onClick={async () => {
              setPauseBusy(true);
              setPauseMessage(null);
              try {
                await setDeploymentPaused(target!, true);
                setPauseMessage("已调用 /pause_deployment（当前核心不持久化该状态）。");
              } catch (cause) {
                setPauseMessage(errorMessage(cause));
              } finally {
                setPauseBusy(false);
              }
            }}
          >
            {pauseBusy ? "请求中…" : "Pause Deployment"}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={pauseBusy || permissions.isReadOnly}
            onClick={async () => {
              setPauseBusy(true);
              setPauseMessage(null);
              try {
                await setDeploymentPaused(target!, false);
                setPauseMessage("已调用 /unpause_deployment。");
              } catch (cause) {
                setPauseMessage(errorMessage(cause));
              } finally {
                setPauseBusy(false);
              }
            }}
          >
            Resume
          </Button>
          {pauseMessage ? (
            <span className="text-xs text-muted-foreground">{pauseMessage}</span>
          ) : null}
        </div>
      </section>

      <Alert>
        <Info className="size-4" />
        <AlertDescription>
          这个 dashboard 只通过公开的 HTTP + WebSocket 协议访问部署，不会把 admin key
          或部署数据发送到第三方。所有请求直连你填写的 Deployment URL。
        </AlertDescription>
      </Alert>
    </div>
  );
}

function InfoRow({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={`truncate text-sm ${mono ? "font-mono text-xs" : ""}`} title={value}>
        {value}
      </dd>
    </div>
  );
}
