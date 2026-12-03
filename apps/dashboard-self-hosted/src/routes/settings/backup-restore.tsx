import { createFileRoute } from "@tanstack/react-router";
import { ArchiveRestore } from "lucide-react";
import { Alert, AlertDescription } from "@vultro/ui/components/alert";
import { EmptyState } from "@/components/app-shell";
import { JsonBlock } from "@/components/ui-kit";
import { useSystemQuery } from "@/lib/deployment";

/**
 * Settings → Backup & Restore。
 *
 * Vultro 核心有 `SnapshotService`（导出 / 恢复 / 校验），但当前 HTTP 层
 * 还没有暴露 dashboard 可用的下载 / 上传端点；系统 UDF 只提供空的历史
 * 列表。页面保留官方 dashboard 的入口，明确说明能力边界，而不是给出
 * 一个会 404 的按钮。
 */
export const Route = createFileRoute("/settings/backup-restore")({
  component: BackupRestore,
});

function BackupRestore() {
  const latestExport = useSystemQuery<unknown>("_system/frontend/latestExport:default");
  const imports = useSystemQuery<unknown[]>("_system/frontend/snapshotImport:list");

  return (
    <div className="flex flex-col gap-4">
      <Alert variant="warning">
        <ArchiveRestore className="size-4" />
        <AlertDescription>
          自托管 Vultro 的核心支持 deployment 快照导出 / 恢复，但当前 HTTP API
          还没有暴露可供浏览器下载 / 上传的端点。需要备份时请在进程层备份 SQLite 文件或 D1
          / DO 数据；云备份集成不可用。
        </AlertDescription>
      </Alert>

      <div className="grid gap-4 lg:grid-cols-2">
        <div className="rounded-xl border border-border bg-card p-4">
          <h3 className="mb-2 text-sm font-semibold">Latest export</h3>
          {latestExport ? (
            <JsonBlock value={latestExport} maxHeight="12rem" />
          ) : (
            <p className="text-sm text-muted-foreground">没有可用的导出记录。</p>
          )}
        </div>
        <div className="rounded-xl border border-border bg-card p-4">
          <h3 className="mb-2 text-sm font-semibold">Snapshot imports</h3>
          {imports && imports.length > 0 ? (
            <JsonBlock value={imports} maxHeight="12rem" />
          ) : (
            <p className="text-sm text-muted-foreground">没有导入记录。</p>
          )}
        </div>
      </div>

      <EmptyState
        icon={ArchiveRestore}
        title="Backup & Restore 需要平台层支持"
        description="后续可以在 HTTP 层增加 /deployment/snapshot 下载与上传端点，再把这里接到真实快照。"
      />
    </div>
  );
}
