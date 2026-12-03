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
import {
  nanosToMillis,
  parseComponentModules,
  type CronJob,
  type PaginatedScheduledJobs,
} from "@/lib/system-types";
import { useAsyncResource } from "@/lib/use-async";

/**
 * Schedules 内容。
 *
 * 对齐官方：
 * - Scheduled Functions / Cron Jobs 两个下划线 Tab；
 * - Scheduled Functions：All functions 过滤 + Cancel All + 可排序表格；
 * - Cron Jobs：Total cron jobs 计数、Name / Schedule / Function /
 *   Next/Last Run / Args / More 列；
 * - 空状态：Schedule functions to run later + Learn more；
 * - Args 使用官方同款右侧代码面板。
 */

export type SchedulesTab = "scheduled" | "crons";

type Tab = SchedulesTab;

const PAGE_SIZE = 50;

/** 把 UDF 中的 `[args]` 字节还原成可读 JSON。 */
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

/** 官方 Cron Jobs 的 Schedule 列展示的是人类可读的 UTC 时间。 */
function cronScheduleLabel(cron: CronJob): string {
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
    const normalized = hour % 12 === 0 ? 12 : hour % 12;
    const suffix = hour < 12 ? "AM" : "PM";
    return `${normalized}:${String(minute).padStart(2, "0")} ${suffix} UTC`;
  };
  switch (schedule.type) {
    case "interval": {
      const seconds = Number(schedule.seconds ?? 0);
      if (seconds % 3600 === 0) {
        return `Every ${seconds / 3600} hour${seconds === 3600 ? "" : "s"}`;
      }
      if (seconds % 60 === 0) {
        return `Every ${seconds / 60} minute${seconds === 60 ? "" : "s"}`;
      }
      return `Every ${seconds} seconds`;
    }
    case "hourly":
      return `Every hour at :${String(minute).padStart(2, "0")} UTC`;
    case "daily":
      return `At ${clock(Number(schedule.hourUTC ?? 0))}`;
    case "weekly":
      return `Every ${schedule.dayOfWeek ?? "week"} at ${clock(
        Number(schedule.hourUTC ?? 0),
      )}`;
    case "cron":
      return schedule.cron ?? "";
    default:
      return "";
  }
}

/** “Next run in 6 hours” 形式的相对时间。 */
function nextRunLabel(cron: CronJob): string {
  const next = nanosToMillis(cron.nextTs);
  if (next === null) return "";
  const diff = next - Date.now();
  if (diff <= 0) return "Next run soon";
  const minutes = Math.max(1, Math.round(diff / 60_000));
  if (minutes < 60) return `Next run in ${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `Next run in ${hours} hour${hours === 1 ? "" : "s"}`;
  const days = Math.round(hours / 24);
  return `Next run in ${days} day${days === 1 ? "" : "s"}`;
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
  const [tab, setTab] = useState<Tab>(initialTab);

  // 路由切换（浏览器前进/后退或直接打开深层链接）时同步当前 Tab。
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

  // 服务端已经分页；这里只在当前页内按 nextTs 排序，与官方表头排序一致。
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
   * 官方 Schedules 的两个 Tab 是独立 URL：
   * `/schedules/functions` 与 `/schedules/crons`，并保留 `?component=`.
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
      <div className="flex gap-4 border-b border-border">
        <TabButton active={tab === "scheduled"} onClick={() => selectTab("scheduled")}>
          Scheduled Functions
        </TabButton>
        <TabButton active={tab === "crons"} onClick={() => selectTab("crons")}>
          Cron Jobs
        </TabButton>
      </div>

      {error ? <p className="text-sm text-destructive">Action failed: {error}</p> : null}

      {tab === "scheduled" ? (
        <>
          <div className="flex max-w-6xl flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Filter scheduled runs by function"
                className="h-8 w-80 max-w-full rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
                value={filterPath}
                onChange={(event) => {
                  setFilterPath(event.target.value);
                  setPage(0);
                }}
              >
                <option value="">All functions</option>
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
                Cancel All
              </Button>
            </div>

            {!jobs.data ? (
              <TableSkeleton />
            ) : (
              <>
                <div className="min-h-[41rem] overflow-hidden rounded-xl border border-border dark:border-white/20">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-32">
                          <span className="inline-flex items-center gap-1">
                            ID
                            <Info className="size-3 text-muted-foreground" />
                          </span>
                        </TableHead>
                        <TableHead>
                          <button
                            type="button"
                            className="inline-flex items-center gap-1 hover:text-foreground"
                            onClick={() => setSortAsc((value) => !value)}
                          >
                            Scheduled Time
                            {sortAsc ? (
                              <ChevronDown className="size-3 rotate-180" />
                            ) : (
                              <ChevronDown className="size-3" />
                            )}
                          </button>
                        </TableHead>
                        <TableHead>Status</TableHead>
                        <TableHead>Function</TableHead>
                        <TableHead className="w-16 text-right">
                          <div className="relative inline-flex">
                            <Button
                              variant="ghost"
                              size="icon-xs"
                              aria-label="Open table settings"
                              title="Open table settings"
                              onClick={() => setSettingsOpen((value) => !value)}
                            >
                              <Settings2 />
                            </Button>
                            {settingsOpen ? (
                              <div className="absolute top-full right-0 z-30 mt-1 flex w-44 flex-col rounded-lg border border-border bg-popover p-1 text-xs shadow-md">
                                <button
                                  type="button"
                                  className="flex items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-muted"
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
                                  {paused ? "Resume live updates" : "Pause live updates"}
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
                              <div className="flex size-12 items-center justify-center rounded-xl bg-gradient-to-br from-fuchsia-500/20 to-sky-500/20 text-fuchsia-600 dark:text-fuchsia-300">
                                <Timer className="size-6" />
                              </div>
                              <div className="flex flex-col gap-1">
                                <p className="text-base font-medium">
                                  Schedule functions to run later
                                </p>
                                <p className="text-sm text-muted-foreground">
                                  Scheduled functions can run after an amount of time
                                  passes, or at a specific date.
                                </p>
                              </div>
                              <a
                                href="https://docs.convex.dev/scheduling/scheduled-functions"
                                target="_blank"
                                rel="noreferrer"
                                className="text-sm text-primary underline-offset-4 hover:underline"
                              >
                                Learn more about scheduled functions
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
                                aria-label="Cancel scheduled job"
                                title="Cancel scheduled job"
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
          <p className="text-sm text-muted-foreground">
            Total cron jobs {visibleCrons.length}
          </p>
          <div className="overflow-hidden rounded-xl border border-border dark:border-white/20">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Schedule</TableHead>
                  <TableHead>Function</TableHead>
                  <TableHead>Next/Last Run</TableHead>
                  <TableHead>Args</TableHead>
                  <TableHead className="w-10" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {visibleCrons.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={6} className="p-0">
                      <div className="flex flex-col items-center gap-3 py-20 text-center">
                        <div className="flex size-12 items-center justify-center rounded-xl bg-gradient-to-br from-fuchsia-500/20 to-sky-500/20 text-fuchsia-600 dark:text-fuchsia-300">
                          <Repeat className="size-6" />
                        </div>
                        <p className="text-base font-medium">No cron jobs</p>
                        <p className="text-sm text-muted-foreground">
                          Define crons in convex/crons.ts to run functions on a schedule.
                        </p>
                      </div>
                    </TableCell>
                  </TableRow>
                ) : (
                  visibleCrons.map((cron) => (
                    <Fragment key={cron._id}>
                      <TableRow>
                        <TableCell className="text-xs">{cron.name}</TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          {cronScheduleLabel(cron)}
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
                        <TableCell className="text-xs text-muted-foreground">
                          {nextRunLabel(cron)}
                        </TableCell>
                        <TableCell>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="gap-1.5 text-xs"
                            onClick={() => setArgsCron(cron)}
                          >
                            <ExternalLink className="size-3.5" />
                            Arguments
                          </Button>
                        </TableCell>
                        <TableCell>
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label="Show cron job details"
                            title="Show cron job details"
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
                              <span className="text-muted-foreground">Last run</span>
                              <span>
                                {formatRelativeTime(nanosToMillis(cron.prevTs))}
                              </span>
                              <span className="text-muted-foreground">Status</span>
                              <Badge
                                variant={
                                  cron.lastRun?.status?.type === "err"
                                    ? "destructive"
                                    : "outline"
                                }
                              >
                                {cron.lastRun?.status?.type ?? "never"}
                              </Badge>
                              {cron.lastRun?.status?.error ? (
                                <span className="font-mono text-destructive">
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
        title="Cancel all scheduled functions?"
        description="Cancels pending and running scheduled jobs only. Completed history is kept."
        confirmLabel="Cancel All"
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
          <SheetHeader className="border-b border-border px-6 py-4">
            <SheetTitle>Cron job arguments</SheetTitle>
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
          ? "border-primary font-medium text-foreground"
          : "border-transparent text-muted-foreground hover:text-foreground"
      }`}
    >
      {children}
    </button>
  );
}
