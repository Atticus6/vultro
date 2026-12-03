import { createFileRoute } from "@tanstack/react-router";
import { Plug } from "lucide-react";
import { Alert, AlertDescription } from "@vultro/ui/components/alert";
import { EmptyState } from "@/components/app-shell";
import { useSystemQuery } from "@/lib/deployment";

/**
 * Settings → Integrations。
 *
 * 对应官方 dashboard 的 log sinks / S3 export / Fivetran 等集成。自托管
 * Vultro 目前只实现了核心运行时，没有云端 integration 后端，因此系统
 * UDF 返回空列表；页面明确说明这一点，避免用户以为集成坏了。
 */
export const Route = createFileRoute("/settings/integrations")({
  component: IntegrationsSettings,
});

function IntegrationsSettings() {
  const sinks = useSystemQuery<unknown[]>("_system/frontend/listConfiguredSinks:default");

  return (
    <div className="flex flex-col gap-4">
      <Alert>
        <Plug className="size-4" />
        <AlertDescription>
          自托管 Vultro 不包含 Convex Cloud 的托管集成（log streaming / 云备份 /
          Fivetran）。需要日志外送时，可以在部署平台层接采集器，或调用{" "}
          <code>/api/app_metrics/stream_function_logs</code> 自行拉取。
        </AlertDescription>
      </Alert>

      {sinks && sinks.length > 0 ? (
        <ul className="flex flex-col gap-2">
          {sinks.map((sink, index) => (
            <li
              key={index}
              className="rounded-lg border border-border bg-card p-3 font-mono text-xs"
            >
              {JSON.stringify(sink)}
            </li>
          ))}
        </ul>
      ) : (
        <EmptyState
          icon={Plug}
          title="没有配置集成"
          description="当前部署没有 log sink 或云导出目标。"
        />
      )}
    </div>
  );
}
