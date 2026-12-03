import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { Gauge, Plus, Trash2 } from "lucide-react";
import { Badge } from "@vultro/ui/components/badge";
import { Button } from "@vultro/ui/components/button";
import { Checkbox } from "@vultro/ui/components/checkbox";
import { Input } from "@vultro/ui/components/input";
import { Label } from "@vultro/ui/components/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@vultro/ui/components/table";
import { Skeleton } from "@vultro/ui/components/skeleton";
import { EmptyState } from "@/components/app-shell";
import { ConfirmDialog } from "@/components/confirm-dialog";
import {
  createUsageLimit,
  deleteUsageLimit,
  fetchCurrentUsage,
  fetchUsageLimits,
  type UsageLimit,
} from "@/lib/api";
import { useDeployment } from "@/lib/deployment";
import { errorMessage } from "@/lib/format";
import { useAsyncResource } from "@/lib/use-async";

/**
 * Settings → Usage Limits。
 *
 * 读取 `/list_usage_limits` 与 `/get_current_usage`，并支持创建 / 删除
 * 限额。限额存储在后端（SQLite / D1）的 `_vultro_usage_limits` 表，
 * 因此重启后仍然生效。
 *
 * 这里的“用量”是从最近执行日志估算出来的（与核心的
 * `currentUsageFromLogs` 一致），不是计费账单。
 */
export const Route = createFileRoute("/settings/usage-limits")({
  component: UsageLimitsSettings,
});

const METRICS: Array<{ value: string; label: string }> = [
  { value: "functionCalls", label: "Function calls" },
  { value: "queryMutationComputeGbHours", label: "Query/mutation compute (GB-hours)" },
  { value: "actionComputeConvexGbHours", label: "Action compute - Convex (GB-hours)" },
  {
    value: "actionComputeNodeJsGbHours",
    label: "Action compute - Node.js (GB-hours)",
  },
  { value: "actionComputeCpuGbHours", label: "Action compute - CPU (GB-hours)" },
  { value: "databaseIoGb", label: "Database IO (GB)" },
  { value: "searchQueryGb", label: "Search query (GB)" },
  { value: "dataEgressGb", label: "Data egress (GB)" },
  { value: "aiGatewayCostDollars", label: "AI gateway cost (USD)" },
];

const WINDOWS = [
  { value: "day", label: "每天" },
  { value: "month", label: "每月" },
] as const;

const LIMIT_TYPES = [
  { value: "warning", label: "仅警告" },
  { value: "disable", label: "禁用超限函数" },
] as const;

function metricLabel(metric: string): string {
  return METRICS.find((entry) => entry.value === metric)?.label ?? metric;
}

function UsageLimitsSettings() {
  const { target, permissions } = useDeployment();
  const limits = useAsyncResource(
    () => fetchUsageLimits(target!),
    [target?.url, target?.adminKey],
  );
  const usage = useAsyncResource(
    () => fetchCurrentUsage(target!),
    [target?.url, target?.adminKey],
    { intervalMs: 15_000 },
  );

  const [metric, setMetric] = useState("functionCalls");
  const [window, setWindow] = useState<"day" | "month">("month");
  const [limitType, setLimitType] = useState<"warning" | "disable">("warning");
  const [limit, setLimit] = useState("100000");
  const [enabled, setEnabled] = useState(true);
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<UsageLimit | null>(null);
  const [pendingDelete, setPendingDelete] = useState(false);

  async function submit() {
    const numeric = Number(limit);
    if (!Number.isFinite(numeric) || numeric < 0) {
      setFormError("limit 必须是非负数字。");
      return;
    }
    setCreating(true);
    setFormError(null);
    try {
      await createUsageLimit(target!, {
        metric,
        window,
        limitType,
        limit: numeric,
        enabled,
      });
      limits.reload();
      usage.reload();
    } catch (error) {
      setFormError(errorMessage(error));
    } finally {
      setCreating(false);
    }
  }

  async function confirmRemove() {
    if (!removing) return;
    setPendingDelete(true);
    try {
      await deleteUsageLimit(target!, removing.id);
      setRemoving(null);
      limits.reload();
    } catch (error) {
      setFormError(errorMessage(error));
    } finally {
      setPendingDelete(false);
    }
  }

  function currentValue(entry: UsageLimit): number {
    const record = usage.data?.[entry.metric];
    if (!record) return 0;
    return entry.window === "day" ? record.usage.current_day : record.usage.current_month;
  }

  return (
    <div className="flex flex-col gap-4">
      <section className="rounded-xl border border-border bg-card p-4">
        <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold">
          <Gauge className="size-4 text-muted-foreground" />
          新建限额
        </h3>
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
          <div className="flex flex-col gap-1 xl:col-span-2">
            <Label htmlFor="limit-metric" className="text-xs text-muted-foreground">
              指标
            </Label>
            <select
              id="limit-metric"
              className="h-8 rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
              value={metric}
              onChange={(event) => setMetric(event.target.value)}
            >
              {METRICS.map((entry) => (
                <option key={entry.value} value={entry.value}>
                  {entry.label}
                </option>
              ))}
            </select>
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="limit-window" className="text-xs text-muted-foreground">
              周期
            </Label>
            <select
              id="limit-window"
              className="h-8 rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
              value={window}
              onChange={(event) => setWindow(event.target.value as "day" | "month")}
            >
              {WINDOWS.map((entry) => (
                <option key={entry.value} value={entry.value}>
                  {entry.label}
                </option>
              ))}
            </select>
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="limit-type" className="text-xs text-muted-foreground">
              超限行为
            </Label>
            <select
              id="limit-type"
              className="h-8 rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
              value={limitType}
              onChange={(event) =>
                setLimitType(event.target.value as "warning" | "disable")
              }
            >
              {LIMIT_TYPES.map((entry) => (
                <option key={entry.value} value={entry.value}>
                  {entry.label}
                </option>
              ))}
            </select>
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="limit-value" className="text-xs text-muted-foreground">
              阈值
            </Label>
            <Input
              id="limit-value"
              inputMode="decimal"
              className="h-8"
              value={limit}
              onChange={(event) => setLimit(event.target.value)}
            />
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={enabled}
              onCheckedChange={(checked: boolean) => setEnabled(checked)}
            />
            启用
          </label>
          <Button
            size="sm"
            onClick={() => void submit()}
            disabled={creating || permissions.isReadOnly}
          >
            <Plus />
            {creating ? "创建中…" : "创建限额"}
          </Button>
          {permissions.isReadOnly ? (
            <span className="text-xs text-amber-600 dark:text-amber-300">
              只读 admin key，无法修改限额。
            </span>
          ) : null}
          {formError ? (
            <span className="text-sm text-destructive">{formError}</span>
          ) : null}
        </div>
      </section>

      {limits.error ? (
        <p className="text-sm text-destructive">读取限额失败：{limits.error.message}</p>
      ) : null}

      {limits.data === undefined && !limits.error ? (
        <div className="flex flex-col gap-2">
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-full" />
        </div>
      ) : !limits.data || limits.data.length === 0 ? (
        <EmptyState
          icon={Gauge}
          title="还没有用量限额"
          description="创建限额后，核心会在超过阈值时记录警告或禁用对应函数（取决于超限行为）。"
        />
      ) : (
        <div className="overflow-hidden rounded-xl border border-border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Metric</TableHead>
                <TableHead>Window</TableHead>
                <TableHead>Behavior</TableHead>
                <TableHead className="text-right">Limit</TableHead>
                <TableHead className="text-right">Current</TableHead>
                <TableHead>Enabled</TableHead>
                <TableHead className="w-8" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {limits.data.map((entry) => (
                <TableRow key={entry.id}>
                  <TableCell className="text-xs">{metricLabel(entry.metric)}</TableCell>
                  <TableCell className="text-xs">
                    {entry.window === "day" ? "每天" : "每月"}
                  </TableCell>
                  <TableCell>
                    <Badge
                      variant={entry.limitType === "disable" ? "destructive" : "outline"}
                    >
                      {entry.limitType}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-right text-xs tabular-nums">
                    {entry.limit.toLocaleString()}
                  </TableCell>
                  <TableCell className="text-right text-xs tabular-nums">
                    {currentValue(entry).toLocaleString(undefined, {
                      maximumFractionDigits: 4,
                    })}
                  </TableCell>
                  <TableCell className="text-xs">
                    {entry.enabled ? "yes" : "no"}
                  </TableCell>
                  <TableCell>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label="删除限额"
                      title="删除限额"
                      disabled={permissions.isReadOnly}
                      onClick={() => setRemoving(entry)}
                    >
                      <Trash2 />
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open) setRemoving(null);
        }}
        title="删除这条用量限额？"
        description={`${removing ? metricLabel(removing.metric) : ""} · 删除后立即生效。`}
        confirmLabel="删除"
        destructive
        pending={pendingDelete}
        onConfirm={confirmRemove}
      />
    </div>
  );
}
