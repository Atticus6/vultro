import { Fragment, useEffect, useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Info,
  Pause,
  Play,
  Repeat,
  Settings2,
  Timer,
  Trash2,
} from "lucide-react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useConvex, useMutation } from "convex/react";
import { Badge } from "@vultro/ui/components/badge";
import { Button } from "@vultro/ui/components/button";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@vultro/ui/components/sheet";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@vultro/ui/components/table";
import { CodeEditor } from "@/components/code-editor";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Pagination, TableSkeleton } from "@/components/ui-kit";
import { errorMessage, formatRelativeTime, formatTimestamp, shortId } from "@/lib/format";
import { useI18n } from "@/lib/i18n";
import { translate, type Locale } from "@/lib/i18n/messages";
import {
  nanosToMillis,
  parseComponentModules,
  type CronJob,
  type PaginatedScheduledJobs,
} from "@/lib/system-types";
import { useAsyncResource } from "@/lib/use-async";

/**
 * Schedules content.
 *
 * Aligned with the official dashboard:
 * - two underlined tabs: Scheduled Functions / Cron Jobs;
 * - Scheduled Functions: All functions filter + Cancel All + sortable table;
 * - Cron Jobs: Total cron jobs counter, Name / Schedule / Function /
 *   Next/Last Run / Args / More columns;
 * - empty state: Schedule functions to run later + Learn more;
 * - Args uses the same right-hand code panel as the official one.
 */

export type SchedulesTab = "scheduled" | "crons";

type Tab = SchedulesTab;

const PAGE_SIZE = 50;

/** Turn the `[args]` bytes in a UDF into readable JSON. */
function cronArgsJson(cron: CronJob): string {
  const raw = cron.udfArgs;
  if (!raw) return "{}";
  try {
    const bytes =
      raw instanceof Uint8Array ? raw : new Uint8Array(raw as unknown as ArrayBuffer);
    const decoded = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    const value = Array.isArray(decoded) && decoded.length === 1 ? decoded[0] : decoded;
    return JSON.stringify(value ?? {}, null, 2);
  } catch {
    return "{}";
  }
}

/** The official Cron Jobs Schedule column shows a human readable UTC time. */
function cronScheduleLabel(cron: CronJob, locale: Locale): string {
  const schedule = cron.cronSpec?.cronSchedule as
    | {
        type?: string;
        seconds?: number | bigint;
        minuteUTC?: number | bigint | null;
        hourUTC?: number | bigint;
        dayOfWeek?: string;
        cron?: string;
      }
    | undefined;
  if (!schedule) return "";
  const minute = Number(schedule.minuteUTC ?? 0);
  const clock = (hour: number) => {
    if (locale === "zh") {
      return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")} UTC`;
    }
    const normalized = hour % 12 === 0 ? 12 : hour % 12;
    const suffix = hour < 12 ? "AM" : "PM";
    return `${normalized}:${String(minute).padStart(2, "0")} ${suffix} UTC`;
  };
  switch (schedule.type) {
    case "interval": {
      const seconds = Number(schedule.seconds ?? 0);
      if (seconds % 3600 === 0) {
        const count = seconds / 3600;
        return translate(
          locale,
          count === 1
            ? "schedules.cron.everyHours.one"
            : "schedules.cron.everyHours.other",
          { count },
        );
      }
      if (seconds % 60 === 0) {
        const count = seconds / 60;
        return translate(
          locale,
          count === 1
            ? "schedules.cron.everyMinutes.one"
            : "schedules.cron.everyMinutes.other",
          { count },
        );
      }
      return translate(locale, "schedules.cron.everySeconds", { count: seconds });
    }
    case "hourly":
      return translate(locale, "schedules.cron.everyHourAt", {
        minute: String(minute).padStart(2, "0"),
      });
    case "daily":
      return translate(locale, "schedules.cron.at", {
        time: clock(Number(schedule.hourUTC ?? 0)),
      });
    case "weekly":
      return translate(locale, "schedules.cron.weekly", {
        day: schedule.dayOfWeek ?? translate(locale, "schedules.cron.week"),
        time: clock(Number(schedule.hourUTC ?? 0)),
      });
    case "cron":
      return schedule.cron ?? "";
    default:
      return "";
  }
}

/** Relative time in the form "Next run in 6 hours". */
function nextRunLabel(cron: CronJob, locale: Locale): string {
  const next = nanosToMillis(cron.nextTs);
  if (next === null) return "";
  const diff = next - Date.now();
  if (diff <= 0) return translate(locale, "schedules.cron.nextSoon");
  const minutes = Math.max(1, Math.round(diff / 60_000));
  if (minutes < 60) {
    return translate(
      locale,
      minutes === 1
        ? "schedules.cron.nextInMinutes.one"
        : "schedules.cron.nextInMinutes.other",
      { count: minutes },
    );
  }
  const hours = Math.round(minutes / 60);
  if (hours < 24) {
    return translate(
      locale,
      hours === 1 ? "schedules.cron.nextInHours.one" : "schedules.cron.nextInHours.other",
      { count: hours },
    );
  }
  const days = Math.round(hours / 24);
  return translate(
    locale,
    days === 1 ? "schedules.cron.nextInDays.one" : "schedules.cron.nextInDays.other",
    { count: days },
  );
}

export function SchedulesView({
  componentId,
  initialTab = "scheduled",
}: {
  componentId: string;
  initialTab?: SchedulesTab;
}) {
  const client = useConvex();
  const navigate = useNavigate();
  const { t, locale } = useI18n();
  const [tab, setTab] = useState<Tab>(initialTab);

  // Sync the active tab on route changes (browser back/forward or opening a deep link).
  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);
  const [page, setPage] = useState(0);
  const [filterPath, setFilterPath] = useState("");
  const [sortAsc, setSortAsc] = useState(true);
  const [paused, setPaused] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [argsCron, setArgsCron] = useState<CronJob | null>(null);
  const [expandedCron, setExpandedCron] = useState<string | null>(null);
  const [cancelAllOpen, setCancelAllOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const jobsArgs = useMemo(
    () => ({
      paginationOpts: { numItems: PAGE_SIZE, cursor: String(page * PAGE_SIZE) },
      ...(filterPath ? { udfPath: filterPath } : {}),
      ...(componentId ? { componentId } : {}),
    }),
    [filterPath, page, componentId],
  );

  const jobs = useAsyncResource(
    () =>
      client.query(
        "_system/frontend/paginatedScheduledJobs:default" as never,
        jobsArgs as never,
      ) as unknown as Promise<PaginatedScheduledJobs>,
    [client, JSON.stringify(jobsArgs)],
    { intervalMs: paused ? undefined : 2_000 },
  );
  const crons = useAsyncResource(
    () =>
      client.query(
        "_system/frontend/listCronJobs:default" as never,
        (componentId ? { componentId } : {}) as never,
      ) as unknown as Promise<CronJob[]>,
    [client, componentId],
    { intervalMs: paused ? undefined : 2_000 },
  );
  const moduleTree = useAsyncResource(
    () =>
      client.query(
        "_system/frontend/modules:listForAllComponents" as never,
        {} as never,
      ) as unknown as Promise<unknown>,
    [client],
  );

  const functionOptions = useMemo(() => {
    const names = new Set<string>();
    for (const component of parseComponentModules(moduleTree.data)) {
      if ((component.component ?? "") !== componentId) continue;
      for (const module of component.modules) {
        const moduleName = module.fileName.replace(/\.js$/, "");
        for (const fn of module.module.functions) {
          names.add(`${moduleName}:${fn.name}`);
        }
      }
    }
    for (const job of jobs.data?.page ?? []) names.add(job.udfPath);
    for (const cron of crons.data ?? []) names.add(cron.udfPath);
    return [...names].sort();
  }, [moduleTree.data, componentId, jobs.data?.page, crons.data]);

  const cancelJob = useMutation(
    "_system/frontend/scheduler:cancel" as never,
  ) as unknown as (args: Record<string, unknown>) => Promise<unknown>;
  const cancelAll = useMutation(
    "_system/frontend/scheduler:cancelAll" as never,
  ) as unknown as (args: Record<string, unknown>) => Promise<unknown>;

  // The server already paginates; sort only within the current page by nextTs, matching the official header sort.
  const rows = useMemo(() => {
    const pageRows = jobs.data?.page ?? [];
    return [...pageRows].sort((a, b) => {
      const left = nanosToMillis(a.nextTs) ?? 0;
      const right = nanosToMillis(b.nextTs) ?? 0;
      return sortAsc ? left - right : right - left;
    });
  }, [jobs.data?.page, sortAsc]);
  const visibleCrons = useMemo(() => {
    const all = crons.data ?? [];
    return filterPath ? all.filter((cron) => cron.udfPath === filterPath) : all;
  }, [crons.data, filterPath]);

  async function runAction(action: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await action();
      jobs.reload();
      crons.reload();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  /**
   * The two official Schedules tabs are separate URLs:
   * `/schedules/functions` and `/schedules/crons`, keeping `?component=`.
   */
  function selectTab(next: Tab) {
    setTab(next);
    void navigate({
      to: next === "scheduled" ? "/schedules/functions" : "/schedules/crons",
      search: componentId ? { component: componentId } : {},
    });
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="border-border flex gap-4 border-b">
        <TabButton active={tab === "scheduled"} onClick={() => selectTab("scheduled")}>
          {t("schedules.scheduledFunctions")}
        </TabButton>
        <TabButton active={tab === "crons"} onClick={() => selectTab("crons")}>
          {t("schedules.cronJobs")}
        </TabButton>
      </div>

      {error ? (
        <p className="text-destructive text-sm">
          {t("schedules.actionFailed", { message: error })}
        </p>
      ) : null}

      {tab === "scheduled" ? (
        <>
          <div className="flex max-w-6xl flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label={t("schedules.filterAria")}
                className="border-input bg-muted focus-visible:border-ring focus-visible:ring-ring/50 h-8 w-80 max-w-full rounded-sm border px-2 text-sm outline-none focus-visible:ring-3"
                value={filterPath}
                onChange={(event) => {
                  setFilterPath(event.target.value);
                  setPage(0);
                }}
              >
                <option value="">{t("schedules.allFunctions")}</option>
                {functionOptions.map((path) => (
                  <option key={path} value={path}>
                    {path}
                  </option>
                ))}
              </select>
              <Button
                variant="destructive"
                size="sm"
                disabled={busy}
                onClick={() => setCancelAllOpen(true)}
              >
                <Trash2 />
                {t("schedules.cancelAll")}
              </Button>
            </div>

            {!jobs.data ? (
              <TableSkeleton />
            ) : (
              <>
                <div className="border-border min-h-[41rem] overflow-hidden rounded-lg border dark:border-white/20">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-32">
                          <span className="inline-flex items-center gap-1">
                            {t("schedules.id")}
                            <Info className="text-muted-foreground size-3" />
                          </span>
                        </TableHead>
                        <TableHead>
                          <button
                            type="button"
                            className="hover:text-foreground inline-flex items-center gap-1"
                            onClick={() => setSortAsc((value) => !value)}
                          >
                            {t("schedules.scheduledTime")}
                            {sortAsc ? (
                              <ChevronDown className="size-3 rotate-180" />
                            ) : (
                              <ChevronDown className="size-3" />
                            )}
                          </button>
                        </TableHead>
                        <TableHead>{t("schedules.status")}</TableHead>
                        <TableHead>{t("schedules.function")}</TableHead>
                        <TableHead className="w-16 text-right">
                          <div className="relative inline-flex">
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              aria-label={t("schedules.tableSettings")}
                              title={t("schedules.tableSettings")}
                              onClick={() => setSettingsOpen((value) => !value)}
                            >
                              <Settings2 />
                            </Button>
                            {settingsOpen ? (
                              <div className="border-border bg-popover absolute top-full right-0 z-30 mt-1 flex w-44 flex-col rounded-lg border p-1 text-xs">
                                <button
                                  type="button"
                                  className="hover:bg-muted flex items-center gap-2 rounded px-2 py-1.5 text-left"
                                  onClick={() => {
                                    setPaused((value) => !value);
                                    setSettingsOpen(false);
                                  }}
                                >
                                  {paused ? (
                                    <Play className="size-3.5" />
                                  ) : (
                                    <Pause className="size-3.5" />
                                  )}
                                  {paused
                                    ? t("schedules.resumeLive")
                                    : t("schedules.pauseLive")}
                                </button>
                              </div>
                            ) : null}
                          </div>
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {rows.length === 0 ? (
                        <TableRow>
                          <TableCell colSpan={5} className="p-0">
                            <div className="flex flex-col items-center gap-3 py-24 text-center">
                              <div className="bg-muted text-foreground flex size-12 items-center justify-center rounded-lg">
                                <Timer className="size-6" />
                              </div>
                              <div className="flex flex-col gap-1">
                                <p className="text-base font-medium">
                                  {t("schedules.emptyScheduledTitle")}
                                </p>
                                <p className="text-muted-foreground text-sm">
                                  {t("schedules.emptyScheduledDescription")}
                                </p>
                              </div>
                              <a
                                href="https://docs.convex.dev/scheduling/scheduled-functions"
                                target="_blank"
                                rel="noreferrer"
                                className="text-primary text-sm underline-offset-4 hover:underline"
                              >
                                {t("schedules.learnScheduled")}
                              </a>
                            </div>
                          </TableCell>
                        </TableRow>
                      ) : (
                        rows.map((job) => (
                          <TableRow key={job._id}>
                            <TableCell className="font-mono text-xs" title={job._id}>
                              {shortId(job._id)}
                            </TableCell>
                            <TableCell
                              className="text-xs"
                              title={formatTimestamp(nanosToMillis(job.nextTs))}
                            >
                              {formatTimestamp(nanosToMillis(job.nextTs))}
                            </TableCell>
                            <TableCell>
                              <Badge variant="outline">
                                {job.state?.type ?? "pending"}
                              </Badge>
                            </TableCell>
                            <TableCell className="font-mono text-xs">
                              {job.component ? `${job.component}/` : ""}
                              {job.udfPath}
                            </TableCell>
                            <TableCell className="text-right">
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                aria-label={t("schedules.cancelJob")}
                                title={t("schedules.cancelJob")}
                                disabled={busy}
                                onClick={() =>
                                  void runAction(() =>
                                    cancelJob({
                                      jobId: job._id,
                                      ...(componentId ? { componentId } : {}),
                                    }),
                                  )
                                }
                              >
                                <Trash2 />
                              </Button>
                            </TableCell>
                          </TableRow>
                        ))
                      )}
                    </TableBody>
                  </Table>
                </div>
                {rows.length > 0 ? (
                  <Pagination
                    page={page}
                    hasPrevious={page > 0}
                    hasNext={!jobs.data.isDone && rows.length > 0}
                    onPrevious={() => setPage((value) => Math.max(0, value - 1))}
                    onNext={() => setPage((value) => value + 1)}
                  />
                ) : null}
              </>
            )}
          </div>
        </>
      ) : !crons.data ? (
        <TableSkeleton />
      ) : (
        <div className="flex max-w-6xl flex-col gap-3">
          <p className="text-muted-foreground text-sm">
            {t("schedules.totalCronJobs", { count: visibleCrons.length })}
          </p>
          <div className="border-border overflow-hidden rounded-lg border dark:border-white/20">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("schedules.name")}</TableHead>
                  <TableHead>{t("schedules.schedule")}</TableHead>
                  <TableHead>{t("schedules.function")}</TableHead>
                  <TableHead>{t("schedules.nextLastRun")}</TableHead>
                  <TableHead>{t("schedules.args")}</TableHead>
                  <TableHead className="w-10" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {visibleCrons.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={6} className="p-0">
                      <div className="flex flex-col items-center gap-3 py-20 text-center">
                        <div className="bg-muted text-foreground flex size-12 items-center justify-center rounded-lg">
                          <Repeat className="size-6" />
                        </div>
                        <p className="text-base font-medium">
                          {t("schedules.emptyCronsTitle")}
                        </p>
                        <p className="text-muted-foreground text-sm">
                          {t("schedules.emptyCronsDescription")}
                        </p>
                      </div>
                    </TableCell>
                  </TableRow>
                ) : (
                  visibleCrons.map((cron) => (
                    <Fragment key={cron._id}>
                      <TableRow>
                        <TableCell className="text-xs">{cron.name}</TableCell>
                        <TableCell className="text-muted-foreground text-xs">
                          {cronScheduleLabel(cron, locale)}
                        </TableCell>
                        <TableCell className="text-xs">
                          <Link
                            to="/functions"
                            search={{ function: cron.udfPath }}
                            className="font-mono underline-offset-4 hover:underline"
                          >
                            {cron.udfPath}
                          </Link>
                        </TableCell>
                        <TableCell className="text-muted-foreground text-xs">
                          {nextRunLabel(cron, locale)}
                        </TableCell>
                        <TableCell>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="gap-1.5 text-xs"
                            onClick={() => setArgsCron(cron)}
                          >
                            <ExternalLink className="size-3.5" />
                            {t("schedules.arguments")}
                          </Button>
                        </TableCell>
                        <TableCell>
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label={t("schedules.cronDetails")}
                            title={t("schedules.cronDetails")}
                            onClick={() =>
                              setExpandedCron((current) =>
                                current === cron._id ? null : cron._id,
                              )
                            }
                          >
                            {expandedCron === cron._id ? (
                              <ChevronDown />
                            ) : (
                              <ChevronRight />
                            )}
                          </Button>
                        </TableCell>
                      </TableRow>
                      {expandedCron === cron._id ? (
                        <TableRow>
                          <TableCell colSpan={6} className="bg-muted/40 text-xs">
                            <div className="flex flex-wrap items-center gap-4">
                              <span className="text-muted-foreground">
                                {t("schedules.lastRun")}
                              </span>
                              <span>
                                {formatRelativeTime(nanosToMillis(cron.prevTs), locale)}
                              </span>
                              <span className="text-muted-foreground">
                                {t("schedules.status")}
                              </span>
                              <Badge
                                variant={
                                  cron.lastRun?.status?.type === "err"
                                    ? "destructive"
                                    : "outline"
                                }
                              >
                                {cron.lastRun?.status?.type ?? t("schedules.never")}
                              </Badge>
                              {cron.lastRun?.status?.error ? (
                                <span className="text-destructive font-mono">
                                  {cron.lastRun.status.error}
                                </span>
                              ) : null}
                            </div>
                          </TableCell>
                        </TableRow>
                      ) : null}
                    </Fragment>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={cancelAllOpen}
        onOpenChange={setCancelAllOpen}
        title={t("schedules.cancelAllTitle")}
        description={t("schedules.cancelAllDescription")}
        confirmLabel={t("schedules.cancelAll")}
        agentConfirm={t("agent.confirm.cancelSchedules")}
        destructive
        pending={busy}
        onConfirm={() =>
          runAction(() => cancelAll(componentId ? { componentId } : {})).then(() =>
            setCancelAllOpen(false),
          )
        }
      />

      <Sheet
        open={argsCron !== null}
        onOpenChange={(open) => {
          if (!open) setArgsCron(null);
        }}
      >
        <SheetContent className="w-full gap-0 p-0 data-[side=right]:sm:!max-w-[42.5rem]">
          <SheetHeader className="border-border border-b px-6 py-4">
            <SheetTitle>{t("schedules.cronArguments")}</SheetTitle>
          </SheetHeader>
          <div className="min-h-0 flex-1 px-6 py-4">
            {argsCron ? (
              <CodeEditor
                language="json"
                height="100%"
                readOnly
                value={cronArgsJson(argsCron)}
              />
            ) : null}
          </div>
        </SheetContent>
      </Sheet>
    </div>
  );
}

function TabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`-mb-px border-b-2 px-1 pb-2 text-sm transition-colors ${
        active
          ? "border-primary text-foreground font-medium"
          : "text-muted-foreground hover:text-foreground border-transparent"
      }`}
    >
      {children}
    </button>
  );
}
