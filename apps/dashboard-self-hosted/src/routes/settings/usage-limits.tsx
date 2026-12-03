import { useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { Info, Plus } from "lucide-react";
import { Button } from "@vultro/ui/components/button";
import { Checkbox } from "@vultro/ui/components/checkbox";
import { Input } from "@vultro/ui/components/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@vultro/ui/components/table";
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
 * 官方布局：Window 的 Monthly / Daily 切换、重置时间、以及
 * Metric / Current usage / Warning threshold / Disable threshold 表格。
 * 阈值通过行内 + 按钮创建，已存在的阈值可点击编辑 / 删除。
 */
export const Route = createFileRoute("/settings/usage-limits")({
  component: UsageLimitsSettings,
});

const METRICS = [
  { value: "functionCalls", label: "Function calls", unit: "calls" },
  {
    value: "queryMutationComputeGbHours",
    label: "Query/Mutation compute",
    unit: "GBh",
  },
  { value: "actionComputeConvexGbHours", label: "Action compute", unit: "GBh" },
  {
    value: "actionComputeNodeJsGbHours",
    label: "Action compute (Node.js)",
    unit: "GBh",
  },
  { value: "actionComputeCpuGbHours", label: "Action compute (CPU)", unit: "GBh" },
  { value: "databaseIoGb", label: "Database I/O", unit: "GB" },
  { value: "searchQueryGb", label: "Search queries", unit: "qGB" },
  { value: "dataEgressGb", label: "Data egress", unit: "GB" },
  { value: "aiGatewayCostDollars", label: "AI Gateway", unit: "USD" },
] as const;

type Window = "month" | "day";
type LimitType = "warning" | "disable";

function resetLabel(window: Window): string {
  const now = new Date();
  const next = new Date(now);
  if (window === "month") {
    next.setUTCMonth(next.getUTCMonth() + 1, 1);
    next.setUTCHours(0, 0, 0, 0);
  } else {
    next.setUTCDate(next.getUTCDate() + 1);
    next.setUTCHours(0, 0, 0, 0);
  }
  const diff = next.getTime() - now.getTime();
  const days = Math.max(0, Math.floor(diff / 86_400_000));
  const hours = Math.max(0, Math.floor((diff % 86_400_000) / 3_600_000));
  const minutes = Math.max(0, Math.floor((diff % 3_600_000) / 60_000));
  return `Resets on ${next.toLocaleDateString(undefined, {
    dateStyle: "long",
  })} (in ${days}d ${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")})`;
}

function UsageLimitsSettings() {
  const { target, permissions } = useDeployment();
  const [window, setWindow] = useState<Window>("month");
  const [editing, setEditing] = useState<{
    metric: string;
    type: LimitType;
    existing?: UsageLimit;
  } | null>(null);
  const [draft, setDraft] = useState("");
  const [draftEnabled, setDraftEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const limits = useAsyncResource(
    () => fetchUsageLimits(target!),
    [target?.url, target?.adminKey],
  );
  const usage = useAsyncResource(
    () => fetchCurrentUsage(target!),
    [target?.url, target?.adminKey],
    { intervalMs: 5_000 },
  );

  const configured = useMemo(() => {
    const map = new Map<string, UsageLimit>();
    for (const limit of limits.data ?? []) {
      map.set(`${limit.metric}:${limit.window}:${limit.limitType}`, limit);
    }
    return map;
  }, [limits.data]);

  const metricLabels = useMemo(
    () => Object.fromEntries(METRICS.map((metric) => [metric.value, metric])),
    [],
  );

  function openCreate(metric: string, type: LimitType, existing?: UsageLimit) {
    if (permissions.isReadOnly) return;
    setEditing({ metric, type, existing });
    setDraft(existing ? String(existing.limit) : "");
    setDraftEnabled(existing?.enabled ?? true);
    setError(null);
  }

  async function save() {
    if (!editing) return;
    const value = Number(draft);
    if (!Number.isFinite(value) || value < 0) {
      setError("Threshold must be a non-negative number.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (editing.existing) {
        await deleteUsageLimit(target!, editing.existing.id);
      }
      await createUsageLimit(target!, {
        metric: editing.metric,
        window,
        limitType: editing.type,
        limit: value,
        enabled: draftEnabled,
      });
      setEditing(null);
      limits.reload();
      usage.reload();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!editing?.existing) return;
    setBusy(true);
    setError(null);
    try {
      await deleteUsageLimit(target!, editing.existing.id);
      setEditing(null);
      limits.reload();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <section className="flex flex-col gap-4 rounded-xl border border-border bg-card p-6">
        <div>
          <h3 className="text-lg font-semibold">Usage Limits</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            Limit how much usage this deployment can consume in a given timeframe.{" "}
            <a
              className="text-primary underline-offset-4 hover:underline"
              href="https://docs.convex.dev/production/state/limits"
              target="_blank"
              rel="noreferrer"
            >
              Learn more about deployment usage limits
            </a>
          </p>
        </div>

        <div className="flex flex-col gap-2">
          <span className="flex items-center gap-1 text-sm font-medium">
            Window
            <Info className="size-3 text-muted-foreground" />
          </span>
          <div className="flex w-fit rounded-lg border border-border p-0.5">
            {(
              [
                ["month", "Monthly"],
                ["day", "Daily"],
              ] as Array<[Window, string]>
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                onClick={() => setWindow(value)}
                className={`rounded-md px-3 py-1 text-sm ${
                  window === value
                    ? "bg-foreground font-medium text-background shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            {window === "month"
              ? "Monthly usage resets on the first of the month, at midnight UTC."
              : "Daily usage resets at midnight UTC."}
          </p>
          <p className="text-xs text-muted-foreground">{resetLabel(window)}</p>
        </div>

        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Metric</TableHead>
              <TableHead>Current usage</TableHead>
              <TableHead>
                <span className="inline-flex items-center gap-1">
                  Warning threshold
                  <Info className="size-3 text-muted-foreground" />
                </span>
              </TableHead>
              <TableHead>
                <span className="inline-flex items-center gap-1">
                  Disable threshold
                  <Info className="size-3 text-muted-foreground" />
                </span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {METRICS.map((metric) => {
              const usageValue =
                usage.data?.[metric.value]?.usage[
                  window === "month" ? "current_month" : "current_day"
                ] ?? 0;
              return (
                <TableRow key={metric.value}>
                  <TableCell className="text-sm">
                    <span className="inline-flex items-center gap-1">
                      {metric.label}
                      <Info className="size-3 text-muted-foreground" />
                    </span>
                  </TableCell>
                  <TableCell className="text-sm tabular-nums">
                    {usageValue.toLocaleString(undefined, {
                      maximumFractionDigits: 4,
                    })}{" "}
                    {metric.unit}
                  </TableCell>
                  {(["warning", "disable"] as LimitType[]).map((type) => {
                    const limit = configured.get(`${metric.value}:${window}:${type}`);
                    const editingThis =
                      editing?.metric === metric.value && editing.type === type;
                    return (
                      <TableCell key={type}>
                        {editingThis ? (
                          <div className="flex min-w-48 flex-col gap-2 py-1">
                            <div className="relative">
                              <Input
                                autoFocus
                                inputMode="decimal"
                                className="h-8 pr-24 text-xs"
                                value={draft}
                                onChange={(event) => setDraft(event.target.value)}
                              />
                              <span className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-xs text-muted-foreground">
                                {metric.unit} / {window === "month" ? "month" : "day"}
                              </span>
                            </div>
                            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                              <Checkbox
                                checked={draftEnabled}
                                onCheckedChange={(checked: boolean) =>
                                  setDraftEnabled(checked)
                                }
                              />
                              Active
                            </label>
                            <div className="flex items-center gap-3 text-xs">
                              <button
                                type="button"
                                className="font-medium text-primary hover:underline"
                                disabled={busy}
                                onClick={() => void save()}
                              >
                                Save
                              </button>
                              <button
                                type="button"
                                className="text-muted-foreground hover:text-foreground"
                                onClick={() => setEditing(null)}
                              >
                                Cancel
                              </button>
                              {editing?.existing ? (
                                <button
                                  type="button"
                                  className="ml-auto text-destructive hover:underline"
                                  disabled={busy}
                                  onClick={() => void remove()}
                                >
                                  Delete
                                </button>
                              ) : null}
                            </div>
                            {error ? (
                              <p className="text-xs text-destructive">{error}</p>
                            ) : null}
                          </div>
                        ) : (
                          <div className="flex items-center gap-1">
                            {limit ? (
                              <button
                                type="button"
                                className="text-sm tabular-nums underline-offset-4 hover:underline"
                                onClick={() => openCreate(metric.value, type, limit)}
                              >
                                {limit.limit.toLocaleString()}
                              </button>
                            ) : (
                              <span className="text-sm text-muted-foreground">–</span>
                            )}
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              aria-label={`Configure ${type} threshold for ${metric.label}`}
                              disabled={permissions.isReadOnly}
                              onClick={() => openCreate(metric.value, type, limit)}
                            >
                              <Plus />
                            </Button>
                          </div>
                        )}
                      </TableCell>
                    );
                  })}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </section>
    </>
  );
}
