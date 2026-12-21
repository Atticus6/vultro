import { SettingsCard } from "@vultro/dashboard-ui";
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
import { useI18n } from "@/lib/i18n";
import { translate, type Locale } from "@/lib/i18n/messages";
import { useDeploymentSettingsHost } from "@/lib/settings-host";
import { useAsyncResource } from "@/lib/use-async";

/**
 * Settings → Usage Limits。
 *
 * Official layout: Monthly / Daily switch in the Window column, reset time, and a
 * Metric / Current usage / Warning threshold / Disable threshold table.
 * Thresholds are created with the inline + button; existing ones can be clicked to edit / delete.
 */
export const Route = createFileRoute("/settings/usage-limits")({
  component: UsageLimitsSettings,
});

const METRICS = [
  {
    value: "functionCalls",
    labelKey: "settings.usage.metric.functionCalls",
    unit: "calls",
  },
  {
    value: "queryMutationComputeGbHours",
    labelKey: "settings.usage.metric.queryMutationCompute",
    unit: "GBh",
  },
  {
    value: "actionComputeConvexGbHours",
    labelKey: "settings.usage.metric.actionCompute",
    unit: "GBh",
  },
  {
    value: "actionComputeNodeJsGbHours",
    labelKey: "settings.usage.metric.actionComputeNode",
    unit: "GBh",
  },
  {
    value: "actionComputeCpuGbHours",
    labelKey: "settings.usage.metric.actionComputeCpu",
    unit: "GBh",
  },
  {
    value: "databaseIoGb",
    labelKey: "settings.usage.metric.databaseIo",
    unit: "GB",
  },
  {
    value: "searchQueryGb",
    labelKey: "settings.usage.metric.searchQuery",
    unit: "qGB",
  },
  {
    value: "dataEgressGb",
    labelKey: "settings.usage.metric.dataEgress",
    unit: "GB",
  },
  {
    value: "aiGatewayCostDollars",
    labelKey: "settings.usage.metric.aiGateway",
    unit: "USD",
  },
] as const;

type Window = "month" | "day";
type LimitType = "warning" | "disable";

function resetLabel(window: Window, locale: Locale): string {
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
  const date = next.toLocaleDateString(locale === "zh" ? "zh-CN" : "en-US", {
    dateStyle: "long",
  });
  return translate(locale, "settings.usage.resetsOn", {
    date,
    days,
    time: `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`,
  });
}

function UsageLimitsSettings() {
  const { target, permissions } = useDeployment();
  const { t, locale } = useI18n();
  const hostedUsage = useDeploymentSettingsHost()?.usage;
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
      setError(t("settings.usage.thresholdError"));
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
      <SettingsCard className="flex flex-col gap-4">
        <div>
          <h3 className="text-section-title">{t("settings.usage.title")}</h3>
          <p className="text-muted-foreground mt-1 text-sm">
            {t("settings.usage.description")}{" "}
            <a
              className="text-primary underline-offset-4 hover:underline"
              href="https://docs.convex.dev/production/state/limits"
              target="_blank"
              rel="noreferrer"
            >
              {t("settings.usage.learnMore")}
            </a>
          </p>
        </div>

        <div className="flex flex-col gap-2">
          <span className="flex items-center gap-1 text-sm font-medium">
            {t("settings.usage.window")}
            <Info className="text-muted-foreground size-3" />
          </span>
          <div className="border-border flex w-fit rounded-lg border p-0.5">
            {(
              [
                ["month", t("settings.usage.monthly")],
                ["day", t("settings.usage.daily")],
              ] as Array<[Window, string]>
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                onClick={() => setWindow(value)}
                className={`rounded-md px-3 py-1 text-sm ${
                  window === value
                    ? "bg-foreground text-background font-medium"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <p className="text-muted-foreground text-xs">
            {window === "month"
              ? t("settings.usage.monthlyReset")
              : t("settings.usage.dailyReset")}
          </p>
          <p className="text-muted-foreground text-xs">{resetLabel(window, locale)}</p>
        </div>

        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t("settings.usage.metric")}</TableHead>
              <TableHead>{t("settings.usage.currentUsage")}</TableHead>
              <TableHead>
                <span className="inline-flex items-center gap-1">
                  {t("settings.usage.warningThreshold")}
                  <Info className="text-muted-foreground size-3" />
                </span>
              </TableHead>
              <TableHead>
                <span className="inline-flex items-center gap-1">
                  {t("settings.usage.disableThreshold")}
                  <Info className="text-muted-foreground size-3" />
                </span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {METRICS.map((metric) => {
              const hostedMetric =
                metric.value === "functionCalls" ||
                metric.value === "actionComputeConvexGbHours";
              const totals =
                hostedUsage !== undefined && hostedMetric
                  ? hostedUsage[metric.value]
                  : usage.data?.[metric.value];
              const usageValue =
                totals?.usage[window === "month" ? "current_month" : "current_day"];
              return (
                <TableRow key={metric.value}>
                  <TableCell className="text-sm">
                    <span className="inline-flex items-center gap-1">
                      {t(metric.labelKey)}
                      <Info className="text-muted-foreground size-3" />
                    </span>
                  </TableCell>
                  <TableCell className="text-sm tabular-nums">
                    {usageValue === undefined
                      ? "—"
                      : `${usageValue.toLocaleString(locale, {
                          maximumSignificantDigits: 5,
                        })} ${metric.unit}`}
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
                              <span className="text-muted-foreground pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-xs">
                                {metric.unit} /{" "}
                                {window === "month"
                                  ? t("settings.usage.month")
                                  : t("settings.usage.day")}
                              </span>
                            </div>
                            <label className="text-muted-foreground flex items-center gap-1.5 text-xs">
                              <Checkbox
                                checked={draftEnabled}
                                onCheckedChange={(checked: boolean) =>
                                  setDraftEnabled(checked)
                                }
                              />
                              {t("settings.usage.active")}
                            </label>
                            <div className="flex items-center gap-3 text-xs">
                              <button
                                type="button"
                                className="text-primary font-medium hover:underline"
                                disabled={busy}
                                onClick={() => void save()}
                              >
                                {t("common.save")}
                              </button>
                              <button
                                type="button"
                                className="text-muted-foreground hover:text-foreground"
                                onClick={() => setEditing(null)}
                              >
                                {t("common.cancel")}
                              </button>
                              {editing?.existing ? (
                                <button
                                  type="button"
                                  className="text-destructive ml-auto hover:underline"
                                  disabled={busy}
                                  onClick={() => void remove()}
                                >
                                  {t("common.delete")}
                                </button>
                              ) : null}
                            </div>
                            {error ? (
                              <p className="text-destructive text-xs">{error}</p>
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
                              <span className="text-muted-foreground text-sm">–</span>
                            )}
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              aria-label={t("settings.usage.configureThreshold", {
                                type: t(
                                  type === "warning"
                                    ? "settings.usage.warning"
                                    : "settings.usage.disable",
                                ),
                                metric: t(metric.labelKey),
                              })}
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
      </SettingsCard>
    </>
  );
}
