import { useEffect, useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { Activity, ChevronDown, ChevronRight, Info } from "lucide-react";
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
  const [rangeMinutes, setRangeMinutes] = useState(60);
  const [functionsOpen, setFunctionsOpen] = useState(true);
  const [concurrencyOpen, setConcurrencyOpen] = useState(true);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);

  const metrics = useAsyncResource(
    () => fetchMetrics(target!, rangeMinutes),
    [target?.url, target?.adminKey, rangeMinutes],
    { intervalMs: 2_000 },
  );
  const bundle = metrics.data;

  useEffect(() => {
    if (bundle) setUpdatedAt(Date.now());
  }, [bundle]);

  const functionCalls = useMemo<ChartSeries[]>(
    () => [
      ...toChartSeries(bundle?.callsByFunction ?? []),
      {
        name: "All functions",
        color: "var(--muted-foreground)",
        points: bundle?.invocations ?? [],
      },
    ],
    [bundle?.callsByFunction, bundle?.invocations],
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

  return (
    <>
      <PageHeader
        icon={Activity}
        title="Health"
        description={
          updatedAt
            ? `实时 · 每 2 秒刷新 · 最后更新 ${new Date(updatedAt).toLocaleTimeString()}`
            : "实时指标来自 /api/app_metrics/*"
        }
        actions={
          <div className="flex items-center gap-1">
            {[
              [15, "15 分钟"],
              [60, "1 小时"],
              [360, "6 小时"],
              [1440, "24 小时"],
            ].map(([minutes, label]) => (
              <Button
                key={minutes}
                variant={rangeMinutes === minutes ? "secondary" : "ghost"}
                size="sm"
                onClick={() => setRangeMinutes(minutes as number)}
              >
                {label}
              </Button>
            ))}
          </div>
        }
      />
      <PageBody>
        {metrics.error ? (
          <p className="text-sm text-destructive">
            读取 metrics 失败：{metrics.error.message}
          </p>
        ) : null}

        <CollapsibleSection
          title="Functions"
          open={functionsOpen}
          onToggle={() => setFunctionsOpen((value) => !value)}
        >
          <div className="grid gap-4 xl:grid-cols-3">
            <ChartCard title="Function Calls" help="每个函数的调用速率（次/秒）">
              <TimeSeriesChart
                series={functionCalls}
                valueFormat={(value) => `${value.toFixed(0)}`}
                emptyLabel={EMPTY_TEXT}
              />
            </ChartCard>
            <ChartCard title="Failure Rate" help="错误数 / 调用数，按时间桶聚合">
              <TimeSeriesChart
                series={failureRate}
                valueFormat={(value) => `${value.toFixed(2)}%`}
                emptyLabel={EMPTY_TEXT}
              />
            </ChartCard>
            <ChartCard title="Cache Hit Rate" help="查询缓存命中率">
              <TimeSeriesChart
                series={cacheHitRate}
                valueFormat={(value) => `${value.toFixed(0)}%`}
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
            <ChartCard title="Scheduler Status" help="调度任务的执行延迟">
              <TimeSeriesChart
                series={schedulerStatus}
                valueFormat={(value) => value.toFixed(2)}
                emptyLabel="Data will appear here as scheduled functions run."
              />
            </ChartCard>
            <ChartCard title="Running Functions" help="当前正在执行的函数数量">
              <EmptyChart />
            </ChartCard>
            <ChartCard title="Queued Functions" help="等待执行的函数数量">
              <EmptyChart />
            </ChartCard>
          </div>
          <div className="mt-4">
            <ChartCard
              title="Subscription Cache Invalidations"
              help="被 mutation 触发失效的订阅数"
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

function ChartCard({
  title,
  help,
  children,
}: {
  title: string;
  help?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-h-64 flex-col gap-2 rounded-xl border border-border bg-card p-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{title}</h3>
        {help ? (
          <span title={help} className="text-muted-foreground">
            <Info className="size-3.5" />
          </span>
        ) : null}
      </div>
      <div className="flex min-h-0 flex-1 flex-col justify-center">{children}</div>
    </div>
  );
}
