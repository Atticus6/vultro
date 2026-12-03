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
import { fetchMetrics } from "@/lib/metrics";
import { useAsyncResource } from "@/lib/use-async";

/**
 * Health 页。
 *
 * 布局对齐官方 Convex dashboard：
 *
 * - Functions：Function Calls / Failure Rate / Cache Hit Rate；
 * - Concurrency：Scheduler Status / Running Functions / Queued Functions；
 * - Subscription Cache Invalidations。
 *
 * 所有指标来自 `/api/app_metrics/*`，每 2 秒刷新。后端没有时间序列的
 * 卡片（Running / Queued Functions、Subscription Cache Invalidations）
 * 显示官方同样的 “Data will appear here as your functions are called.”，
 * 而不是伪造数据。
 */
export const Route = createFileRoute("/")({
  component: HealthPage,
});

const EMPTY_TEXT = "Data will appear here as your functions are called.";

function HealthPage() {
  const { target } = useDeployment();
  // 官方 Health 固定展示最近 1 小时；不额外提供时间范围切换。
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
        name: "Failure rate",
        color: CHART_COLORS[4]!,
        points: bundle?.failureRate ?? [],
      },
    ],
    [bundle?.failureRate],
  );

  const cacheHitRate = useMemo<ChartSeries[]>(
    () => [
      {
        name: "Cache hit rate",
        color: CHART_COLORS[1]!,
        points: bundle?.cacheHitRate ?? [],
      },
    ],
    [bundle?.cacheHitRate],
  );

  const schedulerStatus = useMemo<ChartSeries[]>(
    () => [
      {
        name: "Lag Time (minutes)",
        color: "oklch(72% 0.16 70)",
        points: bundle?.scheduledJobLag ?? [],
      },
    ],
    [bundle?.scheduledJobLag],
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
      <PageHeader icon={Activity} title="Health" />
      <PageBody>
        {metrics.error ? (
          <p className="text-sm text-destructive">
            Failed to load metrics: {metrics.error.message}
          </p>
        ) : null}

        <CollapsibleSection
          title="Functions"
          open={functionsOpen}
          onToggle={() => setFunctionsOpen((value) => !value)}
        >
          <div className="grid gap-4 xl:grid-cols-3">
            <ChartCard
              title="Function Calls"
              help="Function call rate (calls per second)."
            >
              <TimeSeriesChart
                series={functionCalls}
                valueFormat={formatMetricNumber}
                emptyLabel={EMPTY_TEXT}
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
              title="Failure Rate"
              help="Errors divided by calls, aggregated per time bucket."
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
                emptyLabel={EMPTY_TEXT}
              />
            </ChartCard>
            <ChartCard
              title="Cache Hit Rate"
              help="Query cache hit rate."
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
                emptyLabel="Data will appear here as your queries are called."
              />
            </ChartCard>
          </div>
        </CollapsibleSection>

        <CollapsibleSection
          title="Concurrency"
          open={concurrencyOpen}
          onToggle={() => setConcurrencyOpen((value) => !value)}
        >
          <div className="grid gap-4 xl:grid-cols-3">
            <ChartCard title="Scheduler Status" help="Scheduler execution lag.">
              <TimeSeriesChart
                series={schedulerStatus}
                valueFormat={formatMetricNumber}
                emptyLabel="Data will appear here as scheduled functions run."
                // 官方 Scheduler 即使全 0 也显示坐标轴与图例。
                showEmptyLabel={false}
              />
            </ChartCard>
            <ChartCard title="Running Functions" help="Functions currently executing.">
              <TimeSeriesChart
                series={runningFunctions}
                valueFormat={formatMetricNumber}
                emptyLabel={EMPTY_TEXT}
              />
            </ChartCard>
            <ChartCard title="Queued Functions" help="Functions waiting to execute.">
              <TimeSeriesChart
                series={queuedFunctions}
                valueFormat={formatMetricNumber}
                emptyLabel={EMPTY_TEXT}
              />
            </ChartCard>
          </div>
          <div className="mt-4">
            <ChartCard
              title="Subscription Cache Invalidations"
              help="Subscriptions invalidated by mutations."
            >
              <EmptyChart text={EMPTY_TEXT} />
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
          className="-ml-2 gap-1.5 px-2 text-sm font-semibold"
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

function EmptyChart({ text = EMPTY_TEXT }: { text?: string }) {
  return (
    <div className="flex min-h-48 items-center justify-center px-4 text-center text-sm text-muted-foreground">
      {text}
    </div>
  );
}

/** 图表刻度：整数原样输出，小数最多保留两位并去掉尾随零。 */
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
  const [optionsOpen, setOptionsOpen] = useState(false);
  return (
    <div className="relative flex min-h-64 flex-col gap-2 rounded-xl border border-border bg-card p-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{title}</h3>
        <div className="flex items-center gap-1">
          {onVariantChange ? (
            <button
              type="button"
              aria-label={`${title} display options`}
              title="Chart display options"
              className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
              onClick={() => setOptionsOpen((value) => !value)}
            >
              <SlidersHorizontal className="size-3.5" />
            </button>
          ) : null}
          {help ? (
            <button
              type="button"
              aria-label="Show help"
              title={help}
              className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <CircleHelp className="size-3.5" />
            </button>
          ) : null}
        </div>
      </div>
      {optionsOpen && onVariantChange ? (
        <div className="absolute top-9 right-3 z-20 flex w-36 flex-col rounded-lg border border-border bg-popover p-1 text-xs shadow-md">
          {(
            [
              ["heatmap", "Heatmap"],
              ["line", "Line chart"],
            ] as Array<["line" | "heatmap", string]>
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              className="flex items-center justify-between rounded px-2 py-1.5 text-left hover:bg-muted"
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
