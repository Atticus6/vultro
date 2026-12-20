import { createFileRoute } from "@tanstack/react-router";
import { Badge } from "@vultro/ui/components/badge";
import { Button } from "@vultro/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@vultro/ui/components/dialog";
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
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@vultro/ui/components/tabs";
import {
  ArrowUp,
  Check,
  ChevronDown,
  Info,
  Pause,
  Play,
  Search,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { PageBody, PageHeader } from "@/components/app-shell";
import { JsonBlock, PageSkeleton } from "@/components/ui-kit";
import { fetchFunctionLogs, type FunctionLogEntry } from "@/lib/api";
import { useDeployment, useSystemQuery } from "@/lib/deployment";
import {
  formatBytes,
  formatDuration,
  formatLogTimestamp,
  formatRelativeTime,
  formatTimestamp,
  shortId,
} from "@/lib/format";
import { useI18n } from "@/lib/i18n";
import { type Locale, translate } from "@/lib/i18n/messages";
import { parseComponentModules } from "@/lib/system-types";
import type {
  DeploymentEvent,
  PaginatedDeploymentEvents,
} from "@/lib/system-types";
import { useAsyncResource } from "@/lib/use-async";

/**
 * Logs page.
 *
 * Aligned with the official UI: Components / Functions / Log Types filters + search + Pause /
 * Clear Logs; table columns Timestamp / ID / Status / Function.
 *
 * The data is a merged stream:
 * - document events (An admin added/updated/deleted a document ...);
 * - function execution logs (`/api/app_metrics/stream_function_logs`).
 */
export const Route = createFileRoute("/logs")({
  component: LogsPage,
});

const LOG_TYPES = [
  { value: "success", label: "success" },
  { value: "failure", label: "failure" },
  { value: "debug", label: "debug" },
  { value: "log/info", label: "log / info" },
  { value: "warn", label: "warn" },
  { value: "error", label: "error" },
] as const;

type LogType = (typeof LOG_TYPES)[number]["value"];

interface EventRow {
  kind: "event";
  id: string;
  at: number;
  type: LogType;
  message: string;
  event: DeploymentEvent;
}

interface FunctionRow {
  kind: "function";
  id: string;
  at: number;
  type: LogType;
  message: string;
  log: FunctionLogEntry;
}

type LogRow = EventRow | FunctionRow;

function eventSentence(event: DeploymentEvent, locale: Locale): string {
  const key =
    event.action === "add_documents"
      ? "events.added"
      : event.action === "delete_documents"
        ? "events.deleted"
        : "events.updated";
  const table =
    event.metadata.table ?? translate(locale, "events.tableFallback");
  const sentence = translate(locale, key, { table });
  return event.metadata.component
    ? sentence +
        translate(locale, "events.component", {
          component: event.metadata.component,
        })
    : sentence;
}

function LogsPage() {
  const { target } = useDeployment();
  const { t, locale } = useI18n();
  const [componentFilter, setComponentFilter] = useState("");
  const [functionFilter, setFunctionFilter] = useState("");
  const [types, setTypes] = useState<Set<LogType>>(
    () => new Set(LOG_TYPES.map((type) => type.value)),
  );
  const [typesOpen, setTypesOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [paused, setPaused] = useState(false);
  const [asc, setAsc] = useState(false);
  const [clearedAt, setClearedAt] = useState(0);
  const [selected, setSelected] = useState<LogRow | null>(null);
  const typesRef = useRef<HTMLDivElement>(null);

  const events = useSystemQuery<PaginatedDeploymentEvents>(
    "_system/frontend/paginatedDeploymentEvents:default",
    { paginationOpts: { numItems: 200, cursor: "0" } },
  );
  const components = useSystemQuery<Array<{ path: string }>>(
    "_system/frontend/components:list",
  );
  const moduleTree = useSystemQuery<unknown>(
    "_system/frontend/modules:listForAllComponents",
  );

  const functionLogs = useAsyncResource(
    () => fetchFunctionLogs(target!, 0).then((response) => response.entries),
    [target?.url, target?.adminKey],
    { intervalMs: paused ? undefined : 2_500 },
  );

  useEffect(() => {
    if (!typesOpen) return;
    const close = (event: PointerEvent) => {
      if (
        typesRef.current &&
        !typesRef.current.contains(event.target as Node)
      ) {
        setTypesOpen(false);
      }
    };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [typesOpen]);

  const functionOptions = useMemo(() => {
    const result: Array<{ value: string; label: string; component: string }> =
      [];
    for (const component of parseComponentModules(moduleTree)) {
      for (const module of component.modules) {
        const moduleName = module.fileName.replace(/\.js$/, "");
        for (const fn of module.module.functions) {
          const path = `${moduleName}:${fn.name}`;
          result.push({
            value: component.component
              ? `${component.component}/${path}`
              : path,
            label: component.component
              ? `${component.component}/${path}`
              : path,
            component: component.component ?? "",
          });
        }
      }
    }
    return result.sort((a, b) => a.label.localeCompare(b.label));
  }, [moduleTree]);

  const rows = useMemo<LogRow[]>(() => {
    const result: LogRow[] = [];
    for (const event of events?.page ?? []) {
      if (event._creationTime <= clearedAt) continue;
      if (functionFilter) continue;
      if (
        componentFilter &&
        (event.metadata.component ?? "") !== componentFilter
      ) {
        continue;
      }
      if (!types.has("log/info")) continue;
      result.push({
        kind: "event",
        id: event._id,
        at: event._creationTime,
        type: "log/info",
        message: eventSentence(event, locale),
        event,
      });
    }
    for (const log of functionLogs.data ?? []) {
      const at = log.timestamp * 1000;
      if (at <= clearedAt) continue;
      const path = log.componentPath
        ? `${log.componentPath}/${log.identifier}`
        : log.identifier;
      if (functionFilter && path !== functionFilter) continue;
      if (componentFilter && (log.componentPath ?? "") !== componentFilter) {
        continue;
      }
      const type: LogType = log.error ? "failure" : "success";
      if (!types.has(type)) continue;
      const message = `${log.identifier} · ${log.udfType}${
        log.error ? ` · ${log.error}` : ""
      }`;
      result.push({
        kind: "function",
        id: log.requestId,
        at,
        type,
        message,
        log,
      });
    }
    result.sort((a, b) => (asc ? a.at - b.at : b.at - a.at));
    return result;
  }, [
    events?.page,
    functionLogs.data,
    componentFilter,
    functionFilter,
    types,
    clearedAt,
    asc,
    locale,
  ]);

  const visible = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return rows;
    return rows.filter((row) => {
      if (row.kind === "event") {
        return [
          row.message,
          row.event.metadata.table ?? "",
          row.event.metadata.component ?? "",
        ]
          .join(" ")
          .toLowerCase()
          .includes(query);
      }
      return [row.message, row.log.error ?? "", ...row.log.logLines]
        .join(" ")
        .toLowerCase()
        .includes(query);
    });
  }, [rows, search]);

  const componentOptions = useMemo(() => {
    const set = new Set<string>();
    for (const component of components ?? []) set.add(component.path);
    for (const event of events?.page ?? []) {
      if (event.metadata.component) set.add(event.metadata.component);
    }
    return [...set].sort();
  }, [components, events?.page]);

  if (!events || functionLogs.data === undefined) return <PageSkeleton />;

  return (
    <>
      <PageHeader
        icon={Info}
        title={t("logs.title")}
        actions={
          // `min-w-0`: as a flex item the row cannot shrink below its longest <select>,
          // which is wider than a phone screen.
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <select
              aria-label={t("logs.components")}
              className="border-input bg-muted h-8 max-w-full min-w-0 rounded-sm border px-2 text-sm"
              value={componentFilter}
              onChange={(event) => setComponentFilter(event.target.value)}
            >
              <option value="">{t("logs.allComponents")}</option>
              {componentOptions.map((component) => (
                <option key={component} value={component}>
                  {component}
                </option>
              ))}
            </select>
            <select
              aria-label={t("logs.functions")}
              className="border-input bg-muted h-8 max-w-full min-w-0 rounded-sm border px-2 text-sm sm:max-w-56"
              value={functionFilter}
              onChange={(event) => setFunctionFilter(event.target.value)}
            >
              <option value="">{t("logs.allFunctions")}</option>
              {functionOptions
                .filter(
                  (fn) => !componentFilter || fn.component === componentFilter,
                )
                .map((fn) => (
                  <option key={fn.value} value={fn.value}>
                    {fn.label}
                  </option>
                ))}
            </select>
            <div ref={typesRef} className="relative">
              <Button
                variant="outline"
                size="sm"
                className="gap-1"
                onClick={() => setTypesOpen((value) => !value)}
              >
                {types.size === LOG_TYPES.length
                  ? t("logs.allLogTypes")
                  : t("logs.logTypesCount", { count: types.size })}
                <ChevronDown className="size-3.5" />
              </Button>
              {typesOpen ? (
                <div className="border-border bg-popover absolute top-full right-0 z-50 mt-1 flex w-44 flex-col rounded-lg border p-1 text-xs">
                  {LOG_TYPES.map((type) => (
                    <button
                      key={type.value}
                      type="button"
                      className="hover:bg-muted flex items-center justify-between rounded px-2 py-1.5 text-left"
                      onClick={() =>
                        setTypes((current) => {
                          const next = new Set(current);
                          if (next.has(type.value)) next.delete(type.value);
                          else next.add(type.value);
                          return next;
                        })
                      }
                    >
                      {type.label}
                      {types.has(type.value) ? (
                        <Check className="size-3.5" />
                      ) : null}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        }
      />
      <PageBody wide>
        <div className="flex items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2" />
            <Input
              aria-label={t("logs.filterPlaceholder")}
              className="h-8 pr-8 pl-7"
              placeholder={t("logs.filterPlaceholder")}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            {search ? (
              <button
                type="button"
                aria-label={t("logs.clearSearch")}
                className="text-muted-foreground hover:text-foreground absolute top-1/2 right-2 -translate-y-1/2"
                onClick={() => setSearch("")}
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setClearedAt(Date.now())}
          >
            {t("logs.clearLogs")}
          </Button>
        </div>

        <div className="overflow-hidden">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-[10.5rem]">
                  <button
                    type="button"
                    className="hover:text-foreground inline-flex items-center gap-1"
                    onClick={() => setAsc((value) => !value)}
                  >
                    {t("logs.timestamp")}
                    <ChevronDown className="size-3" />
                  </button>
                </TableHead>
                <TableHead className="w-[5.5rem]">{t("logs.id")}</TableHead>
                <TableHead className="w-[5rem]">{t("logs.status")}</TableHead>
                <TableHead>{t("logs.function")}</TableHead>
                <TableHead className="w-24 text-right">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setPaused((value) => !value)}
                  >
                    {paused ? <Play /> : <Pause />}
                    {paused ? t("common.resume") : t("common.pause")}
                  </Button>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.length === 0 ? (
                <TableRow>
                  <TableCell
                    colSpan={5}
                    className="text-muted-foreground py-16 text-center text-sm"
                  >
                    {t("logs.empty")}
                  </TableCell>
                </TableRow>
              ) : (
                visible.map((row) => (
                  <TableRow
                    key={`${row.kind}-${row.id}-${row.at}`}
                    className="cursor-pointer"
                    onClick={() => setSelected(row)}
                  >
                    <TableCell className="text-muted-foreground font-mono text-xs">
                      {formatLogTimestamp(row.at, locale)}
                    </TableCell>
                    <TableCell className="text-muted-foreground font-mono text-xs">
                      {row.kind === "function" ? shortId(row.id) : null}
                    </TableCell>
                    <TableCell>
                      {row.kind === "function" ? (
                        <span className="inline-flex items-center gap-2">
                          <Badge
                            variant={
                              row.type === "failure"
                                ? "destructive"
                                : "secondary"
                            }
                          >
                            {row.type === "failure"
                              ? t("logs.failure")
                              : t("logs.success")}
                          </Badge>
                          <span className="text-muted-foreground text-xs">
                            {formatDuration(row.log.executionTime)}
                          </span>
                        </span>
                      ) : null}
                    </TableCell>
                    <TableCell className="text-xs">
                      {row.kind === "function" ? (
                        <span className="inline-flex items-center gap-1.5">
                          <span className="text-muted-foreground font-mono text-[10px] uppercase">
                            {row.log.udfType.slice(0, 1)}
                          </span>
                          {row.log.identifier}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5">
                          <Info className="text-muted-foreground size-3.5" />
                          {row.message}
                        </span>
                      )}
                    </TableCell>
                    <TableCell />
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
      </PageBody>

      <Dialog
        open={selected !== null}
        onOpenChange={(open) => {
          if (!open) setSelected(null);
        }}
      >
        <DialogContent className="w-[min(46rem,calc(100vw-2rem))]">
          <DialogHeader>
            <DialogTitle className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-[12px]">
                {selected ? formatLogTimestamp(selected.at, locale) : ""}
              </span>
              {selected ? (
                <span className="text-muted-foreground text-[11px] font-normal">
                  ({formatRelativeTime(selected.at, locale)})
                </span>
              ) : null}
              {selected?.kind === "function" ? (
                <span
                  className={
                    selected.type === "failure"
                      ? "text-destructive text-[11px] font-normal"
                      : "text-[11px] font-normal text-emerald-600"
                  }
                >
                  {t(
                    selected.type === "failure"
                      ? "logs.failure"
                      : "logs.success",
                  )}
                </span>
              ) : null}
            </DialogTitle>
            {selected?.kind === "event" ? (
              <DialogDescription>
                {eventSentence(selected.event, locale)}
              </DialogDescription>
            ) : null}
          </DialogHeader>

          {selected?.kind === "event" ? (
            <div className="flex flex-col gap-2 text-sm">
              <JsonBlock value={selected.event} maxHeight="20rem" />
            </div>
          ) : selected?.kind === "function" ? (
            <FunctionLogTabs log={selected.log} at={selected.at} />
          ) : null}

          <DialogFooter>
            <Button variant="outline" onClick={() => setSelected(null)}>
              {t("common.close")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function FunctionLogTabs({ log, at }: { log: FunctionLogEntry; at: number }) {
  const { t } = useI18n();
  const durationMs = log.executionTime * 1000;

  return (
    <Tabs defaultValue="execution" className="gap-3">
      <TabsList variant="line" className="w-full justify-start">
        <TabsTrigger value="execution">{t("logs.execution")}</TabsTrigger>
        <TabsTrigger value="request">{t("logs.request")}</TabsTrigger>
        <TabsTrigger value="functions">{t("logs.functionsCalled")}</TabsTrigger>
      </TabsList>

      <TabsContent value="execution" className="flex flex-col gap-3">
        <div className="border-border overflow-hidden rounded-md border">
          <LogField label={t("logs.executionId")} mono>
            {log.executionId}
          </LogField>
          <LogField label={t("logs.function")} mono>
            {log.identifier}
          </LogField>
          <LogField label={t("logs.type")}>{log.udfType}</LogField>
          <LogField label={t("logs.startedAt")}>{formatTimestamp(at)}</LogField>
          <LogField label={t("logs.completedAt")}>
            {formatTimestamp(at + durationMs)}
          </LogField>
          <LogField label={t("logs.duration")}>
            {formatDuration(log.executionTime)}
          </LogField>
          <LogField label={t("logs.environment")}>{t("logs.convex")}</LogField>
        </div>
        <Resources log={log} />
        {log.error ? (
          <pre className="bg-destructive/10 text-destructive rounded-md p-2 font-mono text-xs">
            {log.error}
          </pre>
        ) : null}
        {log.logLines.length > 0 ? (
          <pre className="thin-scrollbar bg-muted max-h-48 overflow-auto rounded-md p-2 font-mono text-xs">
            {log.logLines.join("\n")}
          </pre>
        ) : null}
      </TabsContent>

      <TabsContent value="request" className="flex flex-col gap-3">
        <div className="border-border overflow-hidden rounded-md border">
          <LogField label={t("logs.requestId")} mono>
            {log.requestId}
          </LogField>
          <LogField label={t("logs.startedAt")}>{formatTimestamp(at)}</LogField>
          <LogField label={t("logs.completedAt")}>
            {formatTimestamp(at + durationMs)}
          </LogField>
          <LogField label={t("logs.duration")}>
            {formatDuration(log.executionTime)}
          </LogField>
          <LogField label={t("logs.identity")}>
            {identityLabel(log.identityType, t)}
          </LogField>
          <LogField label={t("logs.caller")}>
            {callerLabel(log.caller, t)}
          </LogField>
          <LogField label={t("logs.environment")}>{t("logs.convex")}</LogField>
          {log.parentExecutionId ? (
            <LogField label={t("logs.parentExecution")} mono>
              {log.parentExecutionId}
            </LogField>
          ) : null}
        </div>
        <Resources log={log} />
      </TabsContent>

      <TabsContent value="functions" className="flex flex-col gap-2">
        <p className="text-muted-foreground text-sm">
          {t("logs.functionsOutline")}
        </p>
        <div className="flex items-center gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs">
          <Check className="size-3.5 shrink-0 text-emerald-600" />
          <span className="font-mono">{log.identifier}</span>
          <span className="text-muted-foreground">
            ({formatDuration(log.executionTime)})
          </span>
          <ArrowUp className="text-muted-foreground ml-auto size-3.5" />
        </div>
        {log.parentExecutionId ? (
          <p className="text-muted-foreground text-xs">
            {t("logs.nestedUnder")} {log.parentExecutionId}
          </p>
        ) : null}
      </TabsContent>
    </Tabs>
  );
}

function LogField({
  label,
  mono = false,
  children,
}: {
  label: string;
  mono?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="border-border flex items-start gap-3 border-b px-3 py-1.5 text-xs last:border-b-0">
      <span className="text-muted-foreground w-40 shrink-0">{label}</span>
      <span className={mono ? "min-w-0 font-mono break-all" : "min-w-0"}>
        {children}
      </span>
    </div>
  );
}

function Resources({ log }: { log: FunctionLogEntry }) {
  const { t } = useI18n();
  const memoryMb = numberStat(log.usageStats, "memoryMb") || 64;
  const returnBytes =
    log.returnBytes || numberStat(log.usageStats, "returnBytes");
  return (
    <details
      open
      className="group border-border overflow-hidden rounded-md border"
    >
      <summary className="border-border bg-surface-soft flex cursor-pointer list-none items-center gap-1.5 border-b px-3 py-1.5 text-xs font-medium">
        <ChevronDown className="size-3.5 transition-transform group-open:rotate-180" />
        {t("logs.resourcesUsed")}
      </summary>
      <ResourceRow
        label={t("logs.compute")}
        value={`${formatGbHours(memoryMb, log.executionTime)} (${memoryMb} MB for ${formatDuration(log.executionTime)})`}
      />
      <ResourceRow
        label={t("logs.dbIoBandwidth")}
        value={`${formatBytes(numberStat(log.usageStats, "dbBytesRead"))} read, ${formatBytes(numberStat(log.usageStats, "dbBytesWritten"))} written`}
      />
      <ResourceRow
        label={t("logs.fileBandwidth")}
        value={`${formatBytes(numberStat(log.usageStats, "fileBytesRead"))} read, ${formatBytes(numberStat(log.usageStats, "fileBytesWritten"))} written`}
      />
      <ResourceRow
        label={t("logs.textSearch")}
        value={`${formatBytes(numberStat(log.usageStats, "textSearchBytesQueried"))} queried, ${formatBytes(numberStat(log.usageStats, "textSearchBytesWritten"))} written`}
      />
      <ResourceRow
        label={t("logs.vectorSearch")}
        value={`${formatBytes(numberStat(log.usageStats, "vectorSearchBytesQueried"))} queried, ${formatBytes(numberStat(log.usageStats, "vectorSearchBytesWritten"))} written`}
      />
      <ResourceRow
        label={t("logs.returnSize")}
        value={`${formatBytes(returnBytes)} returned`}
      />
    </details>
  );
}

function ResourceRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="border-border flex items-start justify-between gap-3 border-b px-3 py-1.5 text-xs last:border-b-0">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right font-mono">{value}</span>
    </div>
  );
}

function numberStat(
  stats: Record<string, number | null> | undefined,
  key: string,
): number {
  const value = stats?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function formatGbHours(memoryMb: number, durationSeconds: number): string {
  const gbHours = (memoryMb / 1024) * (durationSeconds / 3600);
  return gbHours.toFixed(7) + " GB-hr";
}

function identityLabel(
  identity: string,
  t: ReturnType<typeof useI18n>["t"],
): string {
  if (identity === "system") return t("logs.system");
  if (identity === "user") return t("logs.user");
  return t("logs.anonymous");
}

function callerLabel(
  caller: string,
  t: ReturnType<typeof useI18n>["t"],
): string {
  if (caller === "cron") return t("logs.cronJob");
  if (caller === "scheduler") return t("logs.scheduler");
  if (caller === "http") return t("logs.http");
  if (caller === "nested") return t("logs.nested");
  return t("logs.client");
}
