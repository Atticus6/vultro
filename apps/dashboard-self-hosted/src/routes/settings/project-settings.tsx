import { createFileRoute } from "@tanstack/react-router";
import { FolderCog } from "lucide-react";
import { PageBody, PageHeader } from "@/components/app-shell";
import { JsonBlock } from "@/components/ui-kit";
import { useSystemQuery } from "@/lib/deployment";
import { formatTimestamp } from "@/lib/format";
import type { ProjectSettings } from "@/lib/system-types";

/**
 * Settings → Project Settings。
 *
 * 展示部署上报的 project / team 元数据。自托管版本没有 Convex Cloud 的
 * project 管理后端，因此这里是只读视图；修改项目归属 / 团队需要改部署
 * 配置，而不是 dashboard 数据库。
 */
export const Route = createFileRoute("/settings/project-settings")({
  component: ProjectSettingsPage,
});

function ProjectSettingsPage() {
  const project = useSystemQuery<ProjectSettings>(
    "_system/frontend/projectSettings:default",
  );

  return (
    <>
      <PageHeader
        icon={FolderCog}
        title="Project Settings"
        description="当前部署上报的 project / team 元数据（只读）"
      />
      <PageBody>
        {!project ? (
          <div className="h-24 animate-pulse rounded-xl bg-muted" />
        ) : (
          <>
            <dl className="grid gap-3 rounded-xl border border-border bg-card p-4 text-sm sm:grid-cols-2">
              {[
                ["Name", project.name ?? "—"],
                ["Type", project.deploymentType ?? "self-hosted"],
                ["Deployment URL", project.deploymentUrl ?? "—"],
                ["Team", project.team?.name ?? "—"],
                ["Project", project.project?.name ?? "—"],
                ["Created", project.createdAt ? formatTimestamp(project.createdAt) : "—"],
                ["Updated", project.updatedAt ? formatTimestamp(project.updatedAt) : "—"],
              ].map(([label, value]) => (
                <div key={label} className="flex flex-col gap-0.5">
                  <dt className="text-xs text-muted-foreground">{label}</dt>
                  <dd className="truncate font-mono text-xs" title={value}>
                    {value}
                  </dd>
                </div>
              ))}
            </dl>
            <JsonBlock value={project} maxHeight="24rem" />
          </>
        )}
      </PageBody>
    </>
  );
}
