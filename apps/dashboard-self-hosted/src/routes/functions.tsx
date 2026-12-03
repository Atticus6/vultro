import { useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { Code2, Lock, Play, Search } from "lucide-react";
import { useConvex } from "convex/react";
import { Badge } from "@vultro/ui/components/badge";
import { Button } from "@vultro/ui/components/button";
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
import { Textarea } from "@vultro/ui/components/textarea";
import { EmptyState, PageBody, PageHeader } from "@/components/app-shell";
import { ComponentSelector } from "@/components/component-selector";
import { JsonBlock, PageSkeleton, TableSkeleton } from "@/components/ui-kit";
import { CHART_COLORS, TimeSeriesChart } from "@/components/time-series-chart";
import { fetchFunctionLogs } from "@/lib/api";
import { useDeployment, useSystemQuery } from "@/lib/deployment";
import {
  errorMessage,
  formatDuration,
  formatRelativeTime,
  formatTimestamp,
  parseJsonObject,
} from "@/lib/format";
import { fetchFunctionMetrics } from "@/lib/metrics";
import { parseComponentModules } from "@/lib/system-types";
import { useAsyncResource } from "@/lib/use-async";

/**
 * Functions 页。
 *
 * 对应官方 dashboard 的 FunctionsView：
 * - 左侧按组件 / 模块折叠的函数树，支持搜索；
 * - 右侧详情分 Runner / Statistics / Logs 三个标签页；
 * - Runner 里读取参数 validator，并允许直接运行 query / mutation / action；
 * - Statistics 复用 `/api/usage` 的按函数聚合；
 * - Logs 复用 `/api/app_metrics/stream_function_logs` 并过滤当前函数。
 */
export const Route = createFileRoute("/functions")({
  component: FunctionsPage,
});

interface FunctionEntry {
  path: string;
  component: string | null;
  moduleName: string;
  name: string;
  udfType: string;
  visibility: string;
}

type DetailTab = "runner" | "statistics" | "logs";

function FunctionsPage() {
  const [search, setSearch] = useState("");
  const [componentFilter, setComponentFilter] = useState("");
  const [selected, setSelected] = useState<FunctionEntry | null>(null);

  const moduleTree = useSystemQuery<unknown>(
    "_system/frontend/modules:listForAllComponents",
  );
  const components = useMemo(() => parseComponentModules(moduleTree), [moduleTree]);

  const functions = useMemo(() => {
    const entries: FunctionEntry[] = [];
    for (const component of components) {
      for (const module of component.modules) {
        const moduleName = module.fileName.replace(/\.js$/, "");
        for (const fn of module.module.functions) {
          entries.push({
            path: `${moduleName}:${fn.name}`,
            component: component.component,
            moduleName,
            name: fn.name,
            udfType: fn.udfType,
            visibility: fn.visibility?.kind ?? "public",
          });
        }
      }
    }
    return entries.sort((a, b) => a.path.localeCompare(b.path));
  }, [components]);

  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    return functions.filter((entry) => {
      if ((entry.component ?? "") !== componentFilter) return false;
      if (!query) return true;
      return (
        entry.path.toLowerCase().includes(query) ||
        (entry.component ?? "").toLowerCase().includes(query)
      );
    });
  }, [functions, search, componentFilter]);

  const grouped = useMemo(() => {
    const groups = new Map<string, { label: string; entries: FunctionEntry[] }>();
    for (const entry of filtered) {
      const key = `${entry.component ?? ""}/${entry.moduleName}`;
      const group = groups.get(key) ?? {
        label: entry.moduleName,
        entries: [],
      };
      group.entries.push(entry);
      groups.set(key, group);
    }
    return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [filtered]);

  if (!moduleTree) return <PageSkeleton />;

  return (
    <>
      <PageHeader
        icon={Code2}
        title="Functions"
        description="浏览已注册的 query / mutation / action，并直接在浏览器里运行"
      />
      <PageBody>
        <div className="grid min-h-[32rem] gap-4 lg:grid-cols-[22rem_minmax(0,1fr)]">
          <aside className="flex min-h-0 flex-col gap-2 rounded-xl border border-border bg-card p-3">
            <div className="flex flex-col gap-2">
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="h-8 pl-7"
                  placeholder="Search functions..."
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </div>
              <ComponentSelector value={componentFilter} onChange={setComponentFilter} />
              <span className="text-xs text-muted-foreground">
                {filtered.length} 个函数 · {grouped.length} 个模块
              </span>
            </div>

            <div className="thin-scrollbar -mx-1 flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-1">
              {grouped.map(([key, group]) => (
                <details key={key} open className="rounded-md">
                  <summary className="cursor-pointer rounded px-1 py-1 text-xs font-medium text-muted-foreground hover:bg-muted">
                    {group.label}{" "}
                    <span className="ml-1 text-[10px]">· {group.entries.length}</span>
                  </summary>
                  <div className="flex flex-col gap-0.5 py-0.5 pl-2">
                    {group.entries.map((entry) => {
                      const active =
                        selected?.component === entry.component &&
                        selected.path === entry.path;
                      return (
                        <button
                          key={`${entry.component ?? ""}/${entry.path}`}
                          type="button"
                          onClick={() => setSelected(entry)}
                          className={`flex items-center justify-between gap-2 rounded px-2 py-1 text-left font-mono text-xs hover:bg-muted ${
                            active
                              ? "bg-muted font-medium text-foreground"
                              : "text-muted-foreground"
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-1">
                            {entry.visibility === "internal" ? (
                              <Lock className="size-3 shrink-0 text-muted-foreground" />
                            ) : null}
                            <span className="truncate">{entry.name}</span>
                          </span>
                          <span className="shrink-0 text-[10px] uppercase">
                            {entry.udfType}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </details>
              ))}
              {grouped.length === 0 ? (
                <p className="px-2 py-4 text-xs text-muted-foreground">没有匹配的函数</p>
              ) : null}
            </div>
          </aside>

          {selected ? (
            <FunctionDetail
              key={`${selected.component ?? ""}/${selected.path}`}
              entry={selected}
            />
          ) : (
            <div className="flex min-h-64 items-center justify-center rounded-xl border border-dashed border-border p-6">
              <EmptyState
                icon={Code2}
                title="选择一个函数"
                description="左侧按模块列出所有已注册函数；选中后可以运行、查看统计与日志。"
              />
            </div>
          )}
        </div>
      </PageBody>
    </>
  );
}

function StatsChartCard({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2 rounded-xl border border-border bg-card p-3">
      <h4 className="text-xs font-medium">{title}</h4>
      {children}
    </div>
  );
}

function FunctionDetail({ entry }: { entry: FunctionEntry }) {
  const client = useConvex();
  const { target } = useDeployment();
  const [tab, setTab] = useState<DetailTab>("runner");
  const [argsText, setArgsText] = useState("{}");
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<unknown>(undefined);
  const [error, setError] = useState<string | null>(null);

  const argsValidator = useSystemQuery<string | null>(
    "_system/frontend/modules:argsValidator",
    { function: entry.path },
  );

  const validatorJson = useMemo(() => {
    if (!argsValidator) return null;
    try {
      return JSON.parse(argsValidator) as unknown;
    } catch {
      return argsValidator;
    }
  }, [argsValidator]);

  const functionMetrics = useAsyncResource(
    () => fetchFunctionMetrics(target!, entry.path, entry.component, 60),
    [target?.url, target?.adminKey, entry.path, entry.component, tab],
    { intervalMs: tab === "statistics" ? 2_000 : undefined },
  );

  const logs = useAsyncResource(
    () => fetchFunctionLogs(target!, 0).then((response) => response.entries),
    [target?.url, target?.adminKey, tab],
    { intervalMs: tab === "logs" ? 2_000 : undefined },
  );

  const functionLogs = useMemo(
    () =>
      (logs.data ?? [])
        .filter(
          (log) =>
            log.identifier === entry.path &&
            (log.componentPath ?? "") === (entry.component ?? ""),
        )
        .slice(-30)
        .reverse(),
    [logs.data, entry],
  );

  async function run() {
    setRunning(true);
    setError(null);
    setResult(undefined);
    try {
      const args = parseJsonObject(argsText);
      const componentPath = entry.component ?? undefined;
      const path = entry.path;
      let output: unknown;
      if (entry.udfType === "Query") {
        output = await (
          client.query as unknown as (
            path: string,
            args: Record<string, unknown>,
            options?: { componentPath?: string },
          ) => Promise<unknown>
        )(path, args, componentPath ? { componentPath } : undefined);
      } else if (entry.udfType === "Mutation") {
        output = await (
          client.mutation as unknown as (
            path: string,
            args: Record<string, unknown>,
            options?: { componentPath?: string },
          ) => Promise<unknown>
        )(path, args, componentPath ? { componentPath } : undefined);
      } else {
        output = await (
          client.action as unknown as (
            path: string,
            args: Record<string, unknown>,
            componentPath?: string,
          ) => Promise<unknown>
        )(path, args, componentPath);
      }
      setResult(output);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setRunning(false);
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-1">
          <span className="truncate font-mono text-sm font-medium">
            {entry.component ? `${entry.component}/` : ""}
            {entry.path}
          </span>
          <div className="flex flex-wrap gap-1">
            <Badge variant="outline">{entry.udfType}</Badge>
            <Badge variant={entry.visibility === "public" ? "secondary" : "outline"}>
              {entry.visibility}
            </Badge>
          </div>
        </div>
        <Button size="sm" onClick={() => setTab("runner")}>
          <Play />
          Run Function
        </Button>
      </div>

      <div className="flex items-center gap-1 border-b border-border pb-1">
        {(
          [
            ["runner", "Runner"],
            ["statistics", "Statistics"],
            ["logs", "Logs"],
          ] as Array<[DetailTab, string]>
        ).map(([value, label]) => (
          <Button
            key={value}
            variant={tab === value ? "secondary" : "ghost"}
            size="sm"
            onClick={() => setTab(value)}
          >
            {label}
          </Button>
        ))}
      </div>

      {tab === "runner" ? (
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <Label className="text-xs text-muted-foreground">Args validator</Label>
            {validatorJson === null ? (
              <p className="text-xs text-muted-foreground">
                没有可读取的参数 validator（组件函数或未注册参数校验）。
              </p>
            ) : (
              <JsonBlock value={validatorJson} maxHeight="10rem" />
            )}
          </div>
          <div className="flex flex-col gap-1">
            <Label className="text-xs text-muted-foreground">Arguments (JSON)</Label>
            <Textarea
              className="thin-scrollbar min-h-32 font-mono text-xs"
              value={argsText}
              spellCheck={false}
              onChange={(event) => setArgsText(event.target.value)}
            />
          </div>
          <Button onClick={() => void run()} disabled={running}>
            <Play />
            {running ? "运行中…" : `Run ${entry.udfType}`}
          </Button>
          {error ? <p className="text-sm text-destructive">运行失败：{error}</p> : null}
          {result !== undefined ? (
            <div className="flex flex-col gap-1">
              <Label className="text-xs text-muted-foreground">Result</Label>
              <JsonBlock value={result} maxHeight="16rem" />
            </div>
          ) : null}
        </div>
      ) : null}

      {tab === "statistics" ? (
        <div className="flex flex-col gap-3">
          {functionMetrics.error ? (
            <p className="text-sm text-destructive">
              读取 metrics 失败：{functionMetrics.error.message}
            </p>
          ) : null}
          <div className="grid gap-3 xl:grid-cols-2">
            <StatsChartCard title="Function Calls">
              <TimeSeriesChart
                series={[
                  {
                    name: "calls",
                    color: CHART_COLORS[1]!,
                    points: functionMetrics.data?.invocations ?? [],
                  },
                ]}
                valueFormat={(value) => value.toFixed(1)}
                emptyLabel="Data will appear here as your functions are called."
              />
            </StatsChartCard>
            <StatsChartCard title="Errors">
              <TimeSeriesChart
                series={[
                  {
                    name: "errors",
                    color: CHART_COLORS[4]!,
                    points: functionMetrics.data?.errors ?? [],
                  },
                ]}
                valueFormat={(value) => value.toFixed(0)}
                emptyLabel="Data will appear here as your functions are called."
              />
            </StatsChartCard>
            <StatsChartCard title="Execution Time">
              <TimeSeriesChart
                series={(functionMetrics.data?.latency ?? []).map(
                  ([percentile, points], index) => ({
                    name: `p${percentile}`,
                    points,
                    color: CHART_COLORS[index % CHART_COLORS.length]!,
                  }),
                )}
                valueFormat={(value) => `${(value * 1000).toFixed(1)} ms`}
                emptyLabel="Data will appear here as your functions are called."
              />
            </StatsChartCard>
            <StatsChartCard title="Cache Hit Rate">
              <TimeSeriesChart
                series={[
                  {
                    name: "cache hit",
                    color: CHART_COLORS[0]!,
                    points: functionMetrics.data?.cacheHitRate ?? [],
                  },
                ]}
                valueFormat={(value) => `${value.toFixed(0)}%`}
                emptyLabel="Data will appear here as your queries are called."
              />
            </StatsChartCard>
          </div>
        </div>
      ) : null}

      {tab === "logs" ? (
        <div className="flex flex-col gap-2">
          {!logs.data ? (
            <TableSkeleton rows={4} />
          ) : functionLogs.length === 0 ? (
            <EmptyState
              icon={Code2}
              title="没有该函数的日志"
              description="最近 5000 条执行记录里没有匹配项。"
            />
          ) : (
            <div className="overflow-hidden rounded-lg border border-border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Time</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-right">Duration</TableHead>
                    <TableHead>Error</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {functionLogs.map((log) => (
                    <TableRow key={`${log.executionId}-${log.timestamp}`}>
                      <TableCell
                        className="text-xs text-muted-foreground"
                        title={formatTimestamp(log.timestamp * 1000)}
                      >
                        {formatRelativeTime(log.timestamp * 1000)}
                      </TableCell>
                      <TableCell>
                        {log.error ? (
                          <Badge variant="destructive">error</Badge>
                        ) : (
                          <Badge variant="secondary">ok</Badge>
                        )}
                      </TableCell>
                      <TableCell className="text-right text-xs tabular-nums">
                        {formatDuration(log.executionTime)}
                      </TableCell>
                      <TableCell className="max-w-64 truncate text-xs text-destructive">
                        {log.error ?? "—"}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          {logs.error ? (
            <p className="text-sm text-destructive">读取日志失败：{logs.error.message}</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
