import { createFileRoute } from "@tanstack/react-router";
import { Gauge } from "lucide-react";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@vultro/ui/components/table";
import { PageBody, PageHeader } from "@/components/app-shell";
import { StatCard, TableSkeleton } from "@/components/ui-kit";
import { fetchCurrentUsage, fetchUsage } from "@/lib/api";
import { useDeployment, useSystemQuery } from "@/lib/deployment";
import { formatBytes, formatDuration } from "@/lib/format";
import { useAsyncResource } from "@/lib/use-async";

/**
 * Settings → Project Usage。
 *
 * 官方 dashboard 的 Project Usage 在 Convex Cloud 上展示账单；自托管
 * Vultro 用它展示当前部署的调用统计与按指标估算的用量。
 */
export const Route = createFileRoute("/settings/project-usage")({
  component: ProjectUsage,
});

const METRIC_LABELS: Record<string, string> = {
  functionCalls: "Function calls",
  queryMutationComputeGbHours: "Query/mutation compute (GB-hours)",
  actionComputeConvexGbHours: "Action compute (GB-hours)",
  actionComputeNodeJsGbHours: "Action compute - Node.js (GB-hours)",
  actionComputeCpuGbHours: "Action compute - CPU (GB-hours)",
  databaseIoGb: "Database IO (GB)",
  searchQueryGb: "Search query (GB)",
  dataEgressGb: "Data egress (GB)",
  aiGatewayCostDollars: "AI gateway cost (USD)",
};

function ProjectUsage() {
  const { target } = useDeployment();
  const usage = useAsyncResource(
    () => fetchUsage(target!),
    [target?.url, target?.adminKey],
    { intervalMs: 5_000 },
  );
  const current = useAsyncResource(
    () => fetchCurrentUsage(target!),
    [target?.url, target?.adminKey],
    { intervalMs: 5_000 },
  );
  const projectUsage = useSystemQuery<Record<string, unknown>>(
    "_system/frontend/projectUsage:default",
  );

  return (
    <>
      <PageHeader
        icon={Gauge}
        title="Project Usage"
        description="最近 500 次调用的聚合，以及按日 / 月估算的指标用量"
      />
      <PageBody>
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <StatCard
            label="Invocations"
            value={(usage.data?.totals.invocations ?? 0).toLocaleString()}
          />
          <StatCard
            label="Errors"
            value={(usage.data?.totals.errors ?? 0).toLocaleString()}
          />
          <StatCard
            label="Avg duration"
            value={formatDuration((usage.data?.totals.averageDurationMs ?? 0) / 1000)}
          />
          <StatCard
            label="DB writes"
            value={(usage.data?.totals.databaseWriteDocuments ?? 0).toLocaleString()}
            hint={`${formatBytes(usage.data?.totals.databaseWriteBytes ?? 0)} written`}
          />
        </div>

        {usage.error ? (
          <p className="text-sm text-destructive">
            读取 usage 失败：{usage.error.message}
          </p>
        ) : null}

        {!current.data ? (
          <TableSkeleton rows={6} />
        ) : (
          <div className="overflow-hidden rounded-xl border border-border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Metric</TableHead>
                  <TableHead className="text-right">Today</TableHead>
                  <TableHead className="text-right">This month</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {Object.entries(current.data).map(([metric, value]) => (
                  <TableRow key={metric}>
                    <TableCell className="text-xs">
                      {METRIC_LABELS[metric] ?? metric}
                    </TableCell>
                    <TableCell className="text-right text-xs tabular-nums">
                      {value.usage.current_day.toLocaleString(undefined, {
                        maximumFractionDigits: 6,
                      })}
                    </TableCell>
                    <TableCell className="text-right text-xs tabular-nums">
                      {value.usage.current_month.toLocaleString(undefined, {
                        maximumFractionDigits: 6,
                      })}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}

        {projectUsage ? (
          <div className="rounded-xl border border-border bg-card p-4 text-xs text-muted-foreground">
            <p className="mb-1 font-medium text-foreground">projectUsage</p>
            <pre className="thin-scrollbar max-h-48 overflow-auto font-mono">
              {JSON.stringify(projectUsage, null, 2)}
            </pre>
          </div>
        ) : null}
      </PageBody>
    </>
  );
}
