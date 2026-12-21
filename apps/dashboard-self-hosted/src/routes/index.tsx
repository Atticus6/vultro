import { useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import {
  Activity,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  SlidersHorizontal,
} from "lucide-react";
import { Button } from "@vultro/ui/components/button";
import { PageBody, PageHeader } from "@/components/app-shell";
import {
  CHART_COLORS,
  TimeSeriesChart,
  toChartSeries,
  type ChartSeries,
} from "@/components/time-series-chart";
import { useDeployment } from "@/lib/deployment";
import { useI18n } from "@/lib/i18n";
import { fetchMetrics } from "@/lib/metrics";
import { useAsyncResource } from "@/lib/use-async";

/**
 * Health page.
 *
 * Layout matches the official Convex dashboard:
 *
 * - Functions：Function Calls / Failure Rate / Cache Hit Rate；
 * - Concurrency：Scheduler Status / Running Functions / Queued Functions；
 * - Subscription Cache Invalidations。
 *
 * All metrics come from `/api/app_metrics/*` and refresh every 2 seconds. Cards whose
 * series the backend does not provide (Running / Queued Functions, Subscription Cache
 * Invalidations) show the official "Data will appear here as your functions are called."
 * instead of made-up data.
 */
export const Route = createFileRoute("/")({
  component: HealthPage,
});

function HealthPage() {
  const { target } = useDeployment();
  const { t } = useI18n();
  // The official Health page is fixed to the last hour; no extra range switch.
  const rangeMinutes = 60;
  const [functionsOpen, setFunctionsOpen] = useState(true);
  const [concurrencyOpen, setConcurrencyOpen] = useState(true);
  const [hiddenCalls, setHiddenCalls] = useState<Set<string>>(new Set());
  const [chartVariants, setChartVariants] = useState<Record<string, "line" | "heatmap">>(
    {},
  );

  const metrics = useAsyncResource(
    () => fetchMetrics(target!, rangeMinutes),
    [target?.url, target?.adminKey, rangeMinutes],
    { intervalMs: 2_000 },
  );
  const bundle = metrics.data;

  const functionCalls = useMemo<ChartSeries[]>(
    () => toChartSeries(bundle?.callsByFunction ?? []),
    [bundle?.callsByFunction],
  );

  const failureRate = useMemo<ChartSeries[]>(
    () => [
      {
        name: t("health.series.failureRate"),
        color: CHART_COLORS[4]!,
        points: bundle?.failureRate ?? [],
      },
    ],
    [bundle?.failureRate, t],
  );

  const cacheHitRate = useMemo<ChartSeries[]>(
    () => [
      {
        name: t("health.series.cacheHitRate"),
        color: CHART_COLORS[1]!,
        points: bundle?.cacheHitRate ?? [],
      },
    ],
    [bundle?.cacheHitRate, t],
  );

  const schedulerStatus = useMemo<ChartSeries[]>(
    () => [
      {
        name: t("health.series.schedulerLag"),
        color: "oklch(72% 0.16 70)",
        points: bundle?.scheduledJobLag ?? [],
      },
    ],
    [bundle?.scheduledJobLag, t],
  );

  const runningFunctions = useMemo<ChartSeries[]>(
    () => toChartSeries(bundle?.runningFunctions ?? []),
    [bundle?.runningFunctions],
  );
  const queuedFunctions = useMemo<ChartSeries[]>(
    () => toChartSeries(bundle?.queuedFunctions ?? []),
    [bundle?.queuedFunctions],
  );

  return (
    <>
      <PageHeader icon={Activity} title={t("health.title")} />
      <PageBody wide>
        {metrics.error ? (
          <p className="text-destructive text-sm">
            {t("health.failedMetrics", { message: metrics.error.message })}
          </p>
        ) : null}

        <CollapsibleSection
          title={t("health.functions")}
          open={functionsOpen}
          onToggle={() => setFunctionsOpen((value) => !value)}
        >
          <div className="grid gap-4 xl:grid-cols-3">
            <ChartCard
              title={t("health.functionCalls")}
              help={t("health.functionCallsHelp")}
            >
              <TimeSeriesChart
                series={functionCalls}
                valueFormat={formatMetricNumber}
                emptyLabel={t("health.emptyFunctions")}
                hiddenSeries={hiddenCalls}
                onToggleSeries={(name) =>
                  setHiddenCalls((current) => {
                    const next = new Set(current);
                    if (next.has(name)) next.delete(name);
                    else next.add(name);
                    return next;
                  })
                }
              />
            </ChartCard>
            <ChartCard
              title={t("health.failureRate")}
              help={t("health.failureRateHelp")}
              variant={chartVariants["Failure Rate"] ?? "line"}
              onVariantChange={(variant) =>
                setChartVariants((current) => ({
                  ...current,
                  "Failure Rate": variant,
                }))
              }
            >
              <TimeSeriesChart
                variant={chartVariants["Failure Rate"] ?? "line"}
                series={failureRate}
                valueFormat={(value) => `${formatMetricNumber(value)}%`}
                emptyLabel={t("health.emptyFunctions")}
              />
            </ChartCard>
            <ChartCard
              title={t("health.cacheHitRate")}
              help={t("health.cacheHitRateHelp")}
              variant={chartVariants["Cache Hit Rate"] ?? "line"}
              onVariantChange={(variant) =>
                setChartVariants((current) => ({
                  ...current,
                  "Cache Hit Rate": variant,
                }))
              }
            >
              <TimeSeriesChart
                variant={chartVariants["Cache Hit Rate"] ?? "line"}
                series={cacheHitRate}
                valueFormat={(value) => `${formatMetricNumber(value)}%`}
                emptyLabel={t("health.emptyQueries")}
              />
            </ChartCard>
          </div>
        </CollapsibleSection>

        <CollapsibleSection
          title={t("health.concurrency")}
          open={concurrencyOpen}
          onToggle={() => setConcurrencyOpen((value) => !value)}
        >
          <div className="grid gap-4 xl:grid-cols-3">
            <ChartCard
              title={t("health.schedulerStatus")}
              help={t("health.schedulerStatusHelp")}
            >
              <TimeSeriesChart
                series={schedulerStatus}
                valueFormat={formatMetricNumber}
                emptyLabel={t("health.schedulerEmpty")}
                // The official Scheduler shows axes and legend even when everything is 0.
                showEmptyLabel={false}
              />
            </ChartCard>
            <ChartCard
              title={t("health.runningFunctions")}
              help={t("health.runningFunctionsHelp")}
            >
              <TimeSeriesChart
                series={runningFunctions}
                valueFormat={formatMetricNumber}
                emptyLabel={t("health.emptyFunctions")}
              />
            </ChartCard>
            <ChartCard
              title={t("health.queuedFunctions")}
              help={t("health.queuedFunctionsHelp")}
            >
              <TimeSeriesChart
                series={queuedFunctions}
                valueFormat={formatMetricNumber}
                emptyLabel={t("health.emptyFunctions")}
              />
            </ChartCard>
          </div>
          <div className="mt-4">
            <ChartCard
              title={t("health.subscriptionCache")}
              help={t("health.subscriptionCacheHelp")}
            >
              <EmptyChart text={t("health.emptyFunctions")} />
            </ChartCard>
          </div>
        </CollapsibleSection>
      </PageBody>
    </>
  );
}

function CollapsibleSection({
  title,
  open,
  onToggle,
  children,
}: {
  title: string;
  open: boolean;
  onToggle?: () => void;
  children: React.ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <Button
          variant="ghost"
          size="sm"
          className="-ml-1 gap-2 rounded-sm px-1 py-0.5 text-[13px] font-medium"
          onClick={onToggle}
          disabled={!onToggle}
        >
          {onToggle ? (
            open ? (
              <ChevronDown className="size-4" />
            ) : (
              <ChevronRight className="size-4" />
            )
          ) : null}
          {title}
        </Button>
      </div>
      {open ? children : null}
    </section>
  );
}

function EmptyChart({ text }: { text?: string }) {
  const { t } = useI18n();
  return (
    <div className="text-muted-foreground flex min-h-48 items-center justify-center px-4 text-center text-sm">
      {text ?? t("health.emptyFunctions")}
    </div>
  );
}

/** Chart ticks: integers verbatim, decimals to at most two places with trailing zeros removed. */
function formatMetricNumber(value: number): string {
  if (!Number.isFinite(value)) return "0";
  return Number.isInteger(value)
    ? String(value)
    : value.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}

function ChartCard({
  title,
  help,
  variant,
  onVariantChange,
  children,
}: {
  title: string;
  help?: string;
  variant?: "line" | "heatmap";
  onVariantChange?: (variant: "line" | "heatmap") => void;
  children: React.ReactNode;
}) {
  const { t } = useI18n();
  const [optionsOpen, setOptionsOpen] = useState(false);
  return (
    <div className="border-border bg-card relative flex min-h-64 flex-col gap-3 rounded-lg border p-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-[13px] font-medium">{title}</h3>
        <div className="flex items-center gap-1">
          {onVariantChange ? (
            <button
              type="button"
              aria-label={t("health.chartDisplayOptions", { title })}
              title={t("health.chartDisplayOptionsTitle")}
              className="text-muted-foreground hover:bg-muted hover:text-foreground rounded p-0.5"
              onClick={() => setOptionsOpen((value) => !value)}
            >
              <SlidersHorizontal className="size-3.5" />
            </button>
          ) : null}
          {help ? (
            <button
              type="button"
              aria-label={t("health.showHelp")}
              title={help}
              className="text-muted-foreground hover:bg-muted hover:text-foreground rounded p-0.5"
            >
              <CircleHelp className="size-3.5" />
            </button>
          ) : null}
        </div>
      </div>
      {optionsOpen && onVariantChange ? (
        <div className="border-border bg-popover absolute top-9 right-3 z-20 flex w-36 flex-col rounded-lg border p-1 text-xs">
          {(
            [
              ["heatmap", t("health.heatmap")],
              ["line", t("health.lineChart")],
            ] as Array<["line" | "heatmap", string]>
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              className="hover:bg-muted flex items-center justify-between rounded px-2 py-1.5 text-left"
              onClick={() => {
                onVariantChange(value);
                setOptionsOpen(false);
              }}
            >
              {label}
              {(variant ?? "line") === value ? <span>✓</span> : null}
            </button>
          ))}
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1 flex-col justify-center">{children}</div>
    </div>
  );
}
