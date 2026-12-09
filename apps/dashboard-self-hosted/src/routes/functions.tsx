import { useEffect, useMemo, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowLeft, Code2, Lock, Pause, Play, Search, X } from "lucide-react";
import { useConvex } from "convex/react";
import { Badge } from "@vultro/ui/components/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@vultro/ui/components/dialog";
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
import { EmptyState } from "@/components/app-shell";
import { CodeEditor } from "@/components/code-editor";
import { ComponentSelector } from "@/components/component-selector";
import { JsonBlock, PageSkeleton, TableSkeleton } from "@/components/ui-kit";
import { CHART_COLORS, TimeSeriesChart } from "@/components/time-series-chart";
import { fetchFunctionLogs, type FunctionLogEntry } from "@/lib/api";
import { useDeployment, useSystemQuery } from "@/lib/deployment";
import {
  errorMessage,
  formatDuration,
  formatLogTimestamp,
  formatTimestamp,
  parseJsonObject,
  shortId,
} from "@/lib/format";
import { fetchFunctionMetrics, rateToCounts } from "@/lib/metrics";
import { parseComponentModules } from "@/lib/system-types";
import { useI18n } from "@/lib/i18n";
import { useAsyncResource } from "@/lib/use-async";

/**
 * Functions page.
 *
 * Mirrors the official dashboard's FunctionsView:
 * - left: function tree collapsed by component / module, with search;
 * - right: details split into Runner / Statistics / Logs tabs;
 * - Runner reads the arg validator and runs queries / mutations / actions directly;
 * - Statistics reuses the per-function aggregation from `/api/usage`;
 * - Logs reuses `/api/app_metrics/stream_function_logs` filtered to the current function.
 */
export const Route = createFileRoute("/functions")({
  validateSearch: (
    search: Record<string, unknown>,
  ): { function?: string; component?: string } => ({
    function: typeof search.function === "string" ? search.function : undefined,
    component: typeof search.component === "string" ? search.component : undefined,
  }),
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

type DetailTab = "statistics" | "logs";

function FunctionsPage() {
  const routeSearch = Route.useSearch();
  const navigate = Route.useNavigate();
  const { t } = useI18n();
  const [search, setSearch] = useState("");
  const [componentFilter, setComponentFilter] = useState(routeSearch.component ?? "");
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

  // The official UI deep-links to a function via `/functions?function=demo:logDemo&component=...`;
  // here the selection is restored from the URL once the module list loads, so opening a link lands on the details.
  useEffect(() => {
    const path = routeSearch.function;
    if (!path) {
      setSelected(null);
      return;
    }
    const component = routeSearch.component ?? "";
    const target = functions.find(
      (entry) => entry.path === path && (entry.component ?? "") === component,
    );
    if (target) setSelected(target);
  }, [routeSearch.function, routeSearch.component, functions]);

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
    <div className="flex h-[calc(100dvh-3.5rem)] min-h-0 md:h-dvh">
      {/*
        Master/detail layout. From `lg` up the list and the selected function sit side
        by side; on narrower screens the 25rem list would leave the detail a few pixels
        wide, so the page shows them one at a time and the detail gets a back link.
      */}
      <aside
        className={`${selected ? "hidden lg:flex" : "flex"} w-full shrink-0 flex-col border-r border-border lg:w-[22rem]"}`}
      >
        <div className="flex flex-col gap-2 p-3">
          <ComponentSelector
            value={componentFilter}
            onChange={(next) => {
              setComponentFilter(next);
              void navigate({
                search: next ? { component: next } : {},
              });
            }}
          />
          <h2 className="px-1 text-base font-bold">{t("functions.title")}</h2>
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              className="h-8 pl-7"
              placeholder={t("functions.searchPlaceholder")}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
        </div>

        <div className="thin-scrollbar flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-2 pb-4">
          {grouped.map(([key, group]) => (
            <details key={key} open className="rounded-md">
              <summary className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-muted">
                <Code2 className="size-3.5" />
                {group.label}
              </summary>
              <div className="flex flex-col gap-0.5 py-0.5 pl-4">
                {group.entries.map((entry) => {
                  const active =
                    selected?.component === entry.component &&
                    selected.path === entry.path;
                  return (
                    <button
                      key={`${entry.component ?? ""}/${entry.path}`}
                      type="button"
                      onClick={() => {
                        setSelected(entry);
                        void navigate({
                          search: {
                            function: entry.path,
                            ...(entry.component ? { component: entry.component } : {}),
                          },
                        });
                      }}
                      className={`flex items-center gap-2 rounded px-2 py-1 text-left font-mono text-xs hover:bg-muted ${
                        active
                          ? "bg-muted font-medium text-foreground"
                          : "text-muted-foreground"
                      }`}
                    >
                      <span className="shrink-0 text-[11px]">ƒ</span>
                      <span className="truncate">{entry.name}</span>
                      {entry.visibility === "internal" ? (
                        <Lock className="ml-auto size-3 shrink-0 text-muted-foreground" />
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </details>
          ))}
          {grouped.length === 0 ? (
            <p className="px-2 py-4 text-xs text-muted-foreground">
              {t("functions.noMatching")}
            </p>
          ) : null}
        </div>
      </aside>

      {selected ? (
        <div className="flex min-w-0 flex-1 overflow-y-auto p-4 sm:p-6">
          <FunctionDetail
            key={`${selected.component ?? ""}/${selected.path}`}
            entry={selected}
          />
        </div>
      ) : (
        <div className="hidden flex-1 items-center justify-center p-8 lg:flex">
          <div className="flex w-[26rem] max-w-full items-center gap-4 rounded-lg border border-border bg-card p-6">
            <ArrowLeft className="size-6 shrink-0 text-muted-foreground" />
            <p className="text-sm">{t("functions.selectHint")}</p>
          </div>
        </div>
      )}
    </div>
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
    <div className="flex flex-col gap-2 border border-border bg-card p-3">
      <h4 className="text-xs font-medium">{title}</h4>
      {children}
    </div>
  );
}

function FunctionDetail({ entry }: { entry: FunctionEntry }) {
  const client = useConvex();
  const { target } = useDeployment();
  const { t, locale } = useI18n();
  const [tab, setTab] = useState<DetailTab>("statistics");
  const [runOpen, setRunOpen] = useState(false);
  const [logSearch, setLogSearch] = useState("");
  const [logType, setLogType] = useState<"all" | "success" | "failure">("all");
  const [logsPaused, setLogsPaused] = useState(false);
  const [selectedLog, setSelectedLog] = useState<FunctionLogEntry | null>(null);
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
    [target?.url, target?.adminKey, tab, logsPaused],
    { intervalMs: tab === "logs" && !logsPaused ? 2_000 : undefined },
  );

  const functionLogs = useMemo(() => {
    const query = logSearch.trim().toLowerCase();
    return (logs.data ?? [])
      .filter(
        (log) =>
          log.identifier === entry.path &&
          (log.componentPath ?? "") === (entry.component ?? ""),
      )
      .filter((log) => {
        if (logType === "success" && log.error) return false;
        if (logType === "failure" && !log.error) return false;
        if (!query) return true;
        return [log.error ?? "", ...log.logLines].join(" ").toLowerCase().includes(query);
      })
      .slice(-50)
      .reverse();
  }, [logs.data, entry, logSearch, logType]);

  async function run() {
    setRunning(true);
    setError(null);
    setResult(undefined);
    try {
      const args = parseJsonObject(argsText, locale);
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
    <div className="flex min-w-0 flex-col gap-4">
      {/* Below `lg` the list is replaced by this detail, so it needs a way back. */}
      <Link
        to="/functions"
        search={{}}
        className="inline-flex w-fit items-center gap-1 text-xs text-muted-foreground hover:text-foreground lg:hidden"
      >
        <ArrowLeft className="size-3.5" />
        {t("functions.backToList")}
      </Link>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 className="text-base font-bold">{entry.name}</h3>
          <Badge variant="secondary">{entry.udfType}</Badge>
          <span className="rounded border border-border px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
            {entry.component ? `${entry.component}/` : ""}
            {entry.path}
          </span>
        </div>
        <Button size="sm" onClick={() => setRunOpen(true)}>
          <Play />
          {t("functions.runFunction")}
        </Button>
      </div>

      <div className="flex gap-4 border-b border-border">
        {(
          [
            ["statistics", t("functions.statistics")],
            ["logs", t("functions.logs")],
          ] as Array<[DetailTab, string]>
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            onClick={() => setTab(value)}
            className={`-mb-px border-b-2 px-1 pb-2 text-sm ${
              tab === value
                ? "border-primary font-medium text-foreground"
                : "border-transparent text-muted-foreground"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {runOpen ? (
        <div className="fixed inset-x-0 bottom-0 z-40 flex h-[46vh] flex-col border-t border-border bg-background md:left-[9.75rem]">
          <div className="flex h-10 shrink-0 items-center justify-between border-b border-border px-4">
            <span className="text-sm font-medium">{t("functions.functionInput")}</span>
            <div className="flex items-center gap-2">
              {running ? (
                <span className="text-xs text-muted-foreground">
                  {t("functions.running")}
                </span>
              ) : result !== undefined ? (
                <span className="text-xs text-emerald-600">{t("functions.success")}</span>
              ) : null}
              <span className="text-xs text-muted-foreground">
                {t("functions.output")}
              </span>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t("functions.closePanel")}
                onClick={() => setRunOpen(false)}
              >
                <X />
              </Button>
            </div>
          </div>
          <div className="grid min-h-0 flex-1 grid-cols-2 divide-x divide-border">
            <div className="thin-scrollbar flex min-h-0 flex-col gap-3 overflow-y-auto p-4">
              <div className="flex items-center gap-2">
                <span className="rounded border border-border px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                  {entry.component ? `${entry.component}/` : ""}
                  {entry.path}
                </span>
                <Badge variant="secondary">{entry.udfType}</Badge>
              </div>
              <div className="flex flex-col gap-1">
                <Label className="text-xs text-muted-foreground">
                  {t("functions.argsValidator")}
                </Label>
                {validatorJson === null ? (
                  <p className="text-xs text-muted-foreground">
                    {t("functions.noValidator")}
                  </p>
                ) : (
                  <JsonBlock value={validatorJson} maxHeight="6rem" />
                )}
              </div>
              <div className="flex flex-col gap-1">
                <Label className="text-xs text-muted-foreground">
                  {t("functions.argumentsJson")}
                </Label>
                <CodeEditor
                  language="json"
                  height="12rem"
                  value={argsText}
                  onChange={setArgsText}
                />
              </div>
              <Button className="w-full" onClick={() => void run()} disabled={running}>
                <Play />
                {running
                  ? t("functions.running")
                  : t("functions.runType", { type: entry.udfType })}
              </Button>
              {error ? (
                <p className="text-sm text-destructive">
                  {t("functions.runFailed", { message: error })}
                </p>
              ) : null}
            </div>
            <div className="thin-scrollbar min-h-0 overflow-auto p-4">
              {result !== undefined ? (
                <JsonBlock value={result} maxHeight="calc(46vh - 5rem)" />
              ) : (
                <p className="text-sm italic text-muted-foreground">
                  {t("functions.emptyResult")}
                </p>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {tab === "statistics" ? (
        <div className="flex flex-col gap-3">
          {functionMetrics.error ? (
            <p className="text-sm text-destructive">
              {t("functions.failedMetrics", { message: functionMetrics.error.message })}
            </p>
          ) : null}
          <div className="grid gap-3 xl:grid-cols-3">
            <StatsChartCard title={t("functions.functionCalls")}>
              <TimeSeriesChart
                series={[
                  {
                    name: "calls",
                    color: CHART_COLORS[1]!,
                    points: rateToCounts(functionMetrics.data?.invocations ?? []),
                  },
                ]}
                valueFormat={(value) => value.toFixed(0)}
                showEmptyLabel={false}
              />
            </StatsChartCard>
            <StatsChartCard title={t("functions.errors")}>
              <TimeSeriesChart
                series={[
                  {
                    name: "errors",
                    color: CHART_COLORS[4]!,
                    points: rateToCounts(functionMetrics.data?.errors ?? []),
                  },
                ]}
                valueFormat={(value) => value.toFixed(0)}
                showEmptyLabel={false}
              />
            </StatsChartCard>
            <StatsChartCard title={t("functions.executionTime")}>
              <TimeSeriesChart
                series={(functionMetrics.data?.latency ?? []).map(
                  ([percentile, points], index) => ({
                    name: `p${percentile}`,
                    points,
                    color: CHART_COLORS[index % CHART_COLORS.length]!,
                  }),
                )}
                valueFormat={(value) => `${(value * 1000).toFixed(1)} ms`}
                showEmptyLabel={false}
              />
            </StatsChartCard>
            <StatsChartCard title={t("functions.subscriptionInvalidations")}>
              <div className="flex min-h-48 items-center justify-center px-4 text-center text-sm text-muted-foreground">
                {t("functions.emptyStats")}
              </div>
            </StatsChartCard>
          </div>
        </div>
      ) : null}

      {tab === "logs" ? (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              nativeButton={false}
              render={<Link to="/logs" />}
            >
              {t("functions.viewAllLogs")}
            </Button>
            <div className="relative min-w-48 flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="h-8 pl-7"
                placeholder={t("logs.filterPlaceholder")}
                value={logSearch}
                onChange={(event) => setLogSearch(event.target.value)}
              />
            </div>
            <select
              aria-label={t("functions.logTypes")}
              className="h-8 rounded-sm border border-input bg-muted px-2 text-sm"
              value={logType}
              onChange={(event) =>
                setLogType(event.target.value as "all" | "success" | "failure")
              }
            >
              <option value="all">{t("functions.allLogTypes")}</option>
              <option value="success">{t("logs.success")}</option>
              <option value="failure">{t("logs.failure")}</option>
            </select>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setLogsPaused((value) => !value)}
            >
              <Pause className="size-3.5" />
              {logsPaused ? t("common.resume") : t("common.pause")}
            </Button>
          </div>

          {!logs.data ? (
            <TableSkeleton rows={4} />
          ) : functionLogs.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border p-10 text-center text-sm text-muted-foreground">
              {t("functions.noLogs")}
            </div>
          ) : (
            <div className="overflow-hidden rounded-lg border border-border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t("functions.timestamp")}</TableHead>
                    <TableHead>{t("functions.id")}</TableHead>
                    <TableHead>{t("functions.status")}</TableHead>
                    <TableHead>{t("functions.function")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {functionLogs.map((log) => (
                    <TableRow
                      key={`${log.executionId}-${log.timestamp}`}
                      className="cursor-pointer"
                      onClick={() => setSelectedLog(log)}
                    >
                      <TableCell className="font-mono text-xs text-muted-foreground">
                        {formatLogTimestamp(log.timestamp * 1000, locale)}
                      </TableCell>
                      <TableCell className="font-mono text-xs text-muted-foreground">
                        {shortId(log.requestId)}
                      </TableCell>
                      <TableCell className="text-xs">
                        <span
                          className={log.error ? "text-destructive" : "text-emerald-600"}
                        >
                          {log.error ? t("logs.failure") : t("logs.success")}
                        </span>
                      </TableCell>
                      <TableCell className="text-xs">
                        <span className="inline-flex items-center gap-1.5">
                          <span className="font-mono text-[10px] text-muted-foreground">
                            {log.udfType === "Mutation"
                              ? "M"
                              : log.udfType === "Action"
                                ? "A"
                                : "Q"}
                          </span>
                          <span className="font-mono">{log.identifier}</span>
                          <span className="text-muted-foreground">
                            {formatDuration(log.executionTime)}
                          </span>
                        </span>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          {logs.error ? (
            <p className="text-sm text-destructive">
              {t("functions.failedLogs", { message: logs.error.message })}
            </p>
          ) : null}
        </div>
      ) : null}

      <Dialog
        open={selectedLog !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedLog(null);
        }}
      >
        <DialogContent className="w-[min(42rem,calc(100vw-2rem))]">
          <DialogHeader>
            <DialogTitle>{t("functions.functionLog")}</DialogTitle>
            <DialogDescription>
              {selectedLog ? `${selectedLog.identifier} · ${selectedLog.udfType}` : ""}
            </DialogDescription>
          </DialogHeader>
          {selectedLog ? (
            <div className="flex flex-col gap-3 text-sm">
              <div className="grid gap-2 sm:grid-cols-2">
                <span className="flex justify-between gap-2">
                  <span className="text-muted-foreground">
                    {t("functions.timestamp")}
                  </span>
                  <span>{formatTimestamp(selectedLog.timestamp * 1000)}</span>
                </span>
                <span className="flex justify-between gap-2">
                  <span className="text-muted-foreground">{t("functions.status")}</span>
                  <span>{selectedLog.error ? t("logs.failure") : t("logs.success")}</span>
                </span>
                <span className="flex justify-between gap-2">
                  <span className="text-muted-foreground">{t("functions.duration")}</span>
                  <span>{formatDuration(selectedLog.executionTime)}</span>
                </span>
                <span className="flex justify-between gap-2">
                  <span className="text-muted-foreground">
                    {t("functions.requestId")}
                  </span>
                  <span className="font-mono text-xs">{selectedLog.requestId}</span>
                </span>
              </div>
              {selectedLog.error ? (
                <pre className="rounded-md bg-destructive/10 p-2 font-mono text-xs text-destructive">
                  {selectedLog.error}
                </pre>
              ) : null}
              {selectedLog.logLines.length > 0 ? (
                <pre className="thin-scrollbar max-h-48 overflow-auto rounded-md bg-muted p-2 font-mono text-xs">
                  {selectedLog.logLines.join("\n")}
                </pre>
              ) : null}
              <JsonBlock value={selectedLog} maxHeight="16rem" />
            </div>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setSelectedLog(null)}>
              {t("common.close")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
