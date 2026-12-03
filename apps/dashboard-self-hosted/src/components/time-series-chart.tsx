import { useMemo, useRef, useState } from "react";
import { cn } from "@vultro/ui/lib/utils";
import { CartesianGrid, Line, LineChart, XAxis, YAxis } from "recharts";
import {
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  type ChartConfig,
} from "@vultro/ui/components/chart";
import { timestampToMillis, type MetricSeries } from "@/lib/metrics";
import { useI18n } from "@/lib/i18n";

/**
 * 基于 shadcn 官方 Chart 组件的时间序列图。
 *
 * `@vultro/ui/components/chart` 是 shadcn `base-nova` 的 ChartContainer
 * 实现，底层使用 Recharts；主题色、legend 都走 shadcn 的 `ChartConfig`。
 *
 * Tooltip 没有用 Recharts 的 `<Tooltip>`：它在每次 mousemove 时都会让整张
 * 图重新计算 path / activeDot，多条 series 时能到 200ms。这里用一个独立的
 * `HoverLayer` 覆盖层，只更新 tooltip 自身；图表节点保持稳定。
 */

export const CHART_COLORS = [
  "var(--color-emerald-500)",
  "oklch(62% 0.18 255)",
  "oklch(66% 0.19 305)",
  "oklch(72% 0.16 70)",
  "oklch(64% 0.2 20)",
  "oklch(68% 0.14 190)",
];

export interface ChartSeries {
  name: string;
  color: string;
  points: MetricSeries;
}

interface ChartRow {
  time: number;
  [key: string]: number | null;
}

export function TimeSeriesChart({
  series,
  height = 220,
  valueFormat = (value: number) => value.toFixed(2),
  emptyLabel,
  yMax: yMaxOverride,
  hiddenSeries,
  onToggleSeries,
  variant = "line",
  showEmptyLabel = true,
}: {
  series: ChartSeries[];
  height?: number;
  valueFormat?: (value: number) => string;
  emptyLabel?: string;
  yMax?: number;
  hiddenSeries?: Set<string>;
  onToggleSeries?: (name: string) => void;
  variant?: "line" | "heatmap";
  /** 是否在无数据时显示居中的空状态文案。 */
  showEmptyLabel?: boolean;
}) {
  const { locale, t } = useI18n();
  const label = emptyLabel ?? t("common.noData");
  const visibleSeries = useMemo(
    () => series.filter((entry) => !hiddenSeries?.has(entry.name)),
    [series, hiddenSeries],
  );
  const { rows, config, hasData } = useMemo(() => {
    const valuesBySeries = visibleSeries.map((entry) => {
      const map = new Map<number, number | null>();
      for (const [timestamp, value] of entry.points) {
        map.set(timestampToMillis(timestamp), value);
      }
      return map;
    });

    const timestamps = new Set<number>();
    for (const entry of visibleSeries) {
      for (const [timestamp] of entry.points) {
        timestamps.add(timestampToMillis(timestamp));
      }
    }
    const sorted = [...timestamps].sort((a, b) => a - b);
    const rows: ChartRow[] = sorted.map((time) => {
      const row: ChartRow = { time };
      valuesBySeries.forEach((map, index) => {
        row[`s${index}`] = map.get(time) ?? null;
      });
      return row;
    });

    const config: ChartConfig = Object.fromEntries(
      visibleSeries.map((entry, index) => [
        `s${index}`,
        { label: entry.name, color: entry.color },
      ]),
    );

    return {
      rows,
      config,
      hasData: visibleSeries.some((entry) =>
        entry.points.some(([, value]) => value !== null && Number(value) !== 0),
      ),
    };
  }, [visibleSeries]);

  const now = Date.now();
  const data = rows.length > 0 ? rows : [{ time: now - 60 * 60 * 1000 }, { time: now }];
  // 官方在没有实际数据点时只保留空状态文案，不画坐标轴；Function
  // Statistics 需要坐标轴骨架，因此 showEmptyLabel=false 时仍渲染图表。
  const showChart = rows.length > 0 && (hasData || !showEmptyLabel);

  if (!showChart) {
    return (
      <div className="relative" style={{ height }}>
        {showEmptyLabel ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs text-muted-foreground">
            {label}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex flex-col">
      <div className="relative" style={{ height }}>
        <ChartContainer config={config} className="aspect-auto w-full" style={{ height }}>
          <LineChart data={data} margin={{ left: 4, right: 12, top: 8, bottom: 0 }}>
            <CartesianGrid vertical={false} />
            <XAxis
              dataKey="time"
              tickLine={false}
              axisLine={false}
              minTickGap={36}
              tickFormatter={(value: number) =>
                new Date(value).toLocaleTimeString(locale === "zh" ? "zh-CN" : "en-US", {
                  hour: "numeric",
                  minute: "2-digit",
                })
              }
            />
            <YAxis
              tickLine={false}
              axisLine={false}
              width={48}
              domain={[0, yMaxOverride ?? "auto"]}
              tickFormatter={(value: number) => valueFormat(Number(value))}
            />
            {!onToggleSeries && rows.length > 0 ? (
              <ChartLegend content={<ChartLegendContent className="flex-wrap" />} />
            ) : null}
            {visibleSeries.map((entry, index) => (
              <Line
                key={`${entry.name}-${index}`}
                type="monotone"
                dataKey={`s${index}`}
                name={entry.name}
                stroke={entry.color}
                strokeWidth={2}
                dot={false}
                connectNulls={false}
                isAnimationActive={false}
              />
            ))}
          </LineChart>
        </ChartContainer>
        {rows.length > 0 ? (
          <HoverLayer
            rows={rows}
            series={series}
            valueFormat={valueFormat}
            height={height}
          />
        ) : null}
      </div>
      {onToggleSeries && hasData ? (
        <div className="mt-1 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-xs">
          {series.map((entry) => {
            const hidden = hiddenSeries?.has(entry.name);
            return (
              <button
                key={entry.name}
                type="button"
                onClick={() => onToggleSeries(entry.name)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded px-1 py-0.5 hover:bg-muted",
                  hidden && "opacity-45",
                )}
              >
                <span
                  aria-hidden
                  className="h-0.5 w-2 rounded-full"
                  style={{ backgroundColor: entry.color }}
                />
                <span className="text-muted-foreground">{entry.name}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

interface HoverState {
  index: number;
  x: number;
  y: number;
  width: number;
}

/**
 * 轻量 hover 覆盖层。
 *
 * 只在覆盖层内部更新 state，不触碰 Recharts 的图表节点；tooltip 位置用
 * 百分比/像素计算，避免触发整张图重排。
 */
function HoverLayer({
  rows,
  series,
  valueFormat,
  height,
}: {
  rows: ChartRow[];
  series: ChartSeries[];
  valueFormat: (value: number) => string;
  height: number;
}) {
  const [hover, setHover] = useState<HoverState | null>(null);
  const { locale } = useI18n();
  const container = useRef<HTMLDivElement>(null);

  // Chart 的绘图区：左侧 Y 轴约 52px，右侧 margin 12px，底部 X 轴 / legend
  // 不参与横向计算。
  const plotLeft = 52;
  const plotRight = 12;

  function handleMove(event: React.MouseEvent<HTMLDivElement>) {
    const element = container.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    const usable = Math.max(1, rect.width - plotLeft - plotRight);
    const ratio = (event.clientX - rect.left - plotLeft) / usable;
    const index = Math.min(
      rows.length - 1,
      Math.max(0, Math.round(ratio * (rows.length - 1))),
    );
    setHover({
      index,
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
      width: rect.width,
    });
  }

  const row = hover ? rows[hover.index] : undefined;

  return (
    <div
      ref={container}
      className="absolute inset-0"
      onMouseMove={handleMove}
      onMouseLeave={() => setHover(null)}
    >
      {hover && row ? (
        <>
          <div
            aria-hidden
            className="pointer-events-none absolute top-2 bottom-10 w-px bg-border"
            style={{ left: hover.x }}
          />
          <div
            className="pointer-events-none absolute z-20 grid min-w-36 gap-1.5 rounded-lg border border-border/60 bg-background px-2.5 py-1.5 text-xs shadow-xl"
            style={{
              left: Math.min(hover.x + 14, Math.max(0, hover.width - 190)),
              top: Math.max(8, Math.min(hover.y - 40, height - 150)),
            }}
          >
            <div className="font-medium">
              {new Date(row.time).toLocaleTimeString(locale === "zh" ? "zh-CN" : "en-US")}
            </div>
            {series.map((entry, index) => {
              const value = row[`s${index}`];
              if (value === null || value === undefined) return null;
              return (
                <div key={`${entry.name}-${index}`} className="flex items-center gap-2">
                  <span
                    aria-hidden
                    className="h-0.5 w-2 shrink-0 rounded-full"
                    style={{ backgroundColor: entry.color }}
                  />
                  <span className="text-muted-foreground">{entry.name}</span>
                  <span className="ml-auto font-mono tabular-nums">
                    {valueFormat(Number(value))}
                  </span>
                </div>
              );
            })}
          </div>
        </>
      ) : null}
    </div>
  );
}

/** 把顶 K 的命名序列转成图表输入；颜色按顺序分配。 */
export function toChartSeries(
  named: Array<[string, MetricSeries]>,
  offset = 0,
): ChartSeries[] {
  return named.map(([name, points], index) => ({
    name,
    points,
    color: CHART_COLORS[(offset + index) % CHART_COLORS.length]!,
  }));
}
