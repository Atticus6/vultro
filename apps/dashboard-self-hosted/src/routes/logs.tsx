import { useEffect, useMemo, useRef, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { Check, ChevronDown, Info, Pause, Play, Search, X } from "lucide-react";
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
import { PageBody, PageHeader } from "@/components/app-shell";
import { JsonBlock, PageSkeleton } from "@/components/ui-kit";
import { fetchFunctionLogs, type FunctionLogEntry } from "@/lib/api";
import { useDeployment, useSystemQuery } from "@/lib/deployment";
import {
  formatDuration,
  formatLogTimestamp,
  formatTimestamp,
  shortId,
} from "@/lib/format";
import { parseComponentModules } from "@/lib/system-types";
import type { DeploymentEvent, PaginatedDeploymentEvents } from "@/lib/system-types";
import { useI18n } from "@/lib/i18n";
import { translate, type Locale } from "@/lib/i18n/messages";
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
  const table = event.metadata.table ?? translate(locale, "events.tableFallback");
  const sentence = translate(locale, key, { table });
  return event.metadata.component
    ? sentence +
        translate(locale, "events.component", { component: event.metadata.component })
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
      if (typesRef.current && !typesRef.current.contains(event.target as Node)) {
        setTypesOpen(false);
      }
    };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [typesOpen]);

  const functionOptions = useMemo(() => {
    const result: Array<{ value: string; label: string; component: string }> = [];
    for (const component of parseComponentModules(moduleTree)) {
      for (const module of component.modules) {
        const moduleName = module.fileName.replace(/\.js$/, "");
        for (const fn of module.module.functions) {
          const path = `${moduleName}:${fn.name}`;
          result.push({
            value: component.component ? `${component.component}/${path}` : path,
            label: component.component ? `${component.component}/${path}` : path,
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
      if (componentFilter && (event.metadata.component ?? "") !== componentFilter) {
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
              className="h-8 max-w-full min-w-0 rounded-sm border border-input bg-muted px-2 text-sm"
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
              className="h-8 max-w-full min-w-0 rounded-sm border border-input bg-muted px-2 text-sm sm:max-w-56"
              value={functionFilter}
              onChange={(event) => setFunctionFilter(event.target.value)}
            >
              <option value="">{t("logs.allFunctions")}</option>
              {functionOptions
                .filter((fn) => !componentFilter || fn.component === componentFilter)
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
                <div className="absolute top-full right-0 z-50 mt-1 flex w-44 flex-col rounded-lg border border-border bg-popover p-1 text-xs">
                  {LOG_TYPES.map((type) => (
                    <button
                      key={type.value}
                      type="button"
                      className="flex items-center justify-between rounded px-2 py-1.5 text-left hover:bg-muted"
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
                      {types.has(type.value) ? <Check className="size-3.5" /> : null}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        }
      />
      <PageBody>
        <div className="flex items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              className="h-8 pr-8 pl-7"
              placeholder={t("logs.filterPlaceholder")}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            {search ? (
              <button
                type="button"
                aria-label={t("logs.clearSearch")}
                className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                onClick={() => setSearch("")}
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </div>
          <Button variant="outline" size="sm" onClick={() => setClearedAt(Date.now())}>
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
                    className="inline-flex items-center gap-1 hover:text-foreground"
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
                    className="py-16 text-center text-sm text-muted-foreground"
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
                    <TableCell className="font-mono text-xs text-muted-foreground">
                      {formatLogTimestamp(row.at, locale)}
                    </TableCell>
                    <TableCell className="font-mono text-xs text-muted-foreground">
                      {row.kind === "function" ? shortId(row.id) : null}
                    </TableCell>
                    <TableCell>
                      {row.kind === "function" ? (
                        <span className="inline-flex items-center gap-2">
                          <Badge
                            variant={row.type === "failure" ? "destructive" : "secondary"}
                          >
                            {row.type === "failure"
                              ? t("logs.failure")
                              : t("logs.success")}
                          </Badge>
                          <span className="text-xs text-muted-foreground">
                            {formatDuration(row.log.executionTime)}
                          </span>
                        </span>
                      ) : null}
                    </TableCell>
                    <TableCell className="text-xs">
                      {row.kind === "function" ? (
                        <span className="inline-flex items-center gap-1.5">
                          <span className="font-mono text-[10px] uppercase text-muted-foreground">
                            {row.log.udfType.slice(0, 1)}
                          </span>
                          {row.log.identifier}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5">
                          <Info className="size-3.5 text-muted-foreground" />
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
        <DialogContent className="w-[min(42rem,calc(100vw-2rem))]">
          <DialogHeader>
            <DialogTitle>
              {selected?.kind === "event"
                ? t("logs.deploymentEvent")
                : t("logs.functionLog")}
            </DialogTitle>
            <DialogDescription>
              {selected?.kind === "event"
                ? eventSentence(selected.event, locale)
                : selected?.kind === "function"
                  ? selected.message
                  : ""}
            </DialogDescription>
          </DialogHeader>
          {selected?.kind === "event" ? (
            <div className="flex flex-col gap-2 text-sm">
              <JsonBlock value={selected.event} maxHeight="20rem" />
            </div>
          ) : selected?.kind === "function" ? (
            <div className="flex flex-col gap-3 text-sm">
              <div className="grid gap-2 sm:grid-cols-2">
                <span className="flex justify-between gap-2">
                  <span className="text-muted-foreground">{t("logs.labelFunction")}</span>
                  <span className="font-mono text-xs">{selected.log.identifier}</span>
                </span>
                <span className="flex justify-between gap-2">
                  <span className="text-muted-foreground">{t("logs.type")}</span>
                  <span className="font-mono text-xs">{selected.log.udfType}</span>
                </span>
                <span className="flex justify-between gap-2">
                  <span className="text-muted-foreground">{t("logs.duration")}</span>
                  <span className="font-mono text-xs">
                    {formatDuration(selected.log.executionTime)}
                  </span>
                </span>
                <span className="flex justify-between gap-2">
                  <span className="text-muted-foreground">{t("logs.caller")}</span>
                  <span className="font-mono text-xs">{selected.log.caller}</span>
                </span>
              </div>
              {selected.log.error ? (
                <pre className="rounded-md bg-destructive/10 p-2 font-mono text-xs text-destructive">
                  {selected.log.error}
                </pre>
              ) : null}
              {selected.log.logLines.length > 0 ? (
                <pre className="thin-scrollbar max-h-48 overflow-auto rounded-md bg-muted p-2 font-mono text-xs">
                  {selected.log.logLines.join("\n")}
                </pre>
              ) : null}
              <JsonBlock value={selected.log} maxHeight="16rem" />
            </div>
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
