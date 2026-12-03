import { useMemo, useState } from "react";
import { CalendarClock, Pause, Play, Plus, Repeat, Trash2 } from "lucide-react";
import { useConvex, useMutation } from "convex/react";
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
import { EmptyState } from "@/components/app-shell";
import { ComponentSelector } from "@/components/component-selector";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { JsonBlock, Pagination, TableSkeleton } from "@/components/ui-kit";
import {
  errorMessage,
  formatRelativeTime,
  formatTimestamp,
  parseJsonObject,
} from "@/lib/format";
import {
  nanosToMillis,
  parseComponentModules,
  type CronJob,
  type PaginatedScheduledJobs,
} from "@/lib/system-types";
import { useAsyncResource } from "@/lib/use-async";

/**
 * Schedules 页。
 *
 * 对应官方 dashboard 的 SchedulesView：
 * - Scheduled Functions / Cron Jobs 两个标签页；
 * - 按函数过滤、暂停实时刷新、取消单条 / 全部；
 * - 手动排一个 mutation / action（写入核心 scheduler，与
 *   `ctx.scheduler.runAt` 使用同一条路径）。
 *
 * 调度表不是文档表，写入后不会自动让 Convex 订阅失效，因此这里用
 * 轮询 + 手动 reload，而不是 `useSystemQuery` 的被动订阅。
 */

type Tab = "scheduled" | "crons";

interface SchedulableFunction {
  path: string;
  kind: "Mutation" | "Action";
  component: string | null;
}

const PAGE_SIZE = 50;

export function SchedulesView({ initialTab = "scheduled" }: { initialTab?: Tab }) {
  const client = useConvex();
  const [tab, setTab] = useState<Tab>(initialTab);
  const [componentId, setComponentId] = useState("");
  const [page, setPage] = useState(0);
  const [filterPath, setFilterPath] = useState("");
  const [paused, setPaused] = useState(false);
  const [frozen, setFrozen] = useState<PaginatedScheduledJobs | undefined>();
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

  const cancellable = useMemo<SchedulableFunction[]>(() => {
    const result: SchedulableFunction[] = [];
    for (const component of parseComponentModules(moduleTree.data)) {
      if ((component.component ?? "") !== componentId) continue;
      for (const module of component.modules) {
        const moduleName = module.fileName.replace(/\.js$/, "");
        for (const fn of module.module.functions) {
          if (fn.udfType === "Mutation" || fn.udfType === "Action") {
            result.push({
              path: `${moduleName}:${fn.name}`,
              kind: fn.udfType as "Mutation" | "Action",
              component: component.component,
            });
          }
        }
      }
    }
    return result.sort((a, b) => a.path.localeCompare(b.path));
  }, [moduleTree.data, componentId]);

  const functionOptions = useMemo(() => {
    const names = new Set<string>();
    for (const job of jobs.data?.page ?? []) names.add(job.udfPath);
    for (const cron of crons.data ?? []) names.add(cron.udfPath);
    for (const fn of cancellable) names.add(fn.path);
    return [...names].sort();
  }, [jobs.data?.page, crons.data, cancellable]);

  const cancelJob = useMutation(
    "_system/frontend/scheduler:cancel" as never,
  ) as unknown as (args: Record<string, unknown>) => Promise<unknown>;
  const cancelAll = useMutation(
    "_system/frontend/scheduler:cancelAll" as never,
  ) as unknown as (args: Record<string, unknown>) => Promise<unknown>;
  const scheduleJob = useMutation(
    "_system/frontend/scheduler:schedule" as never,
  ) as unknown as (args: Record<string, unknown>) => Promise<unknown>;

  const rows = paused ? (frozen?.page ?? jobs.data?.page ?? []) : (jobs.data?.page ?? []);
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

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <ComponentSelector
          value={componentId}
          onChange={(next) => {
            setComponentId(next);
            setFilterPath("");
            setPage(0);
          }}
          className="w-56"
        />
        <div className="flex items-center gap-1">
          <Button
            variant={tab === "scheduled" ? "secondary" : "ghost"}
            size="sm"
            onClick={() => setTab("scheduled")}
          >
            <CalendarClock />
            Scheduled Functions
          </Button>
          <Button
            variant={tab === "crons" ? "secondary" : "ghost"}
            size="sm"
            onClick={() => setTab("crons")}
          >
            <Repeat />
            Cron Jobs
          </Button>
        </div>

        <select
          aria-label="按函数过滤"
          className="h-8 max-w-64 rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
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
          variant="outline"
          size="sm"
          onClick={() => {
            if (!paused) setFrozen(jobs.data);
            setPaused((value) => !value);
          }}
        >
          {paused ? <Play /> : <Pause />}
          {paused ? "Resume" : "Pause"}
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={busy || rows.length === 0}
          onClick={() => setCancelAllOpen(true)}
        >
          <Trash2 />
          Cancel All
        </Button>
      </div>

      {error ? <p className="text-sm text-destructive">操作失败：{error}</p> : null}

      {paused ? <Badge variant="outline">实时刷新已暂停</Badge> : null}

      {tab === "scheduled" ? (
        <>
          <ScheduleForm
            functions={cancellable.filter((fn) => !filterPath || fn.path === filterPath)}
            busy={busy}
            onSchedule={async (input) => {
              await runAction(() =>
                scheduleJob({
                  path: input.path,
                  args: parseJsonObject(input.args),
                  runAt: input.runAt,
                  kind: input.kind,
                  ...(componentId ? { componentId } : {}),
                }),
              );
            }}
          />

          {!jobs.data ? (
            <TableSkeleton />
          ) : rows.length === 0 ? (
            <EmptyState
              icon={CalendarClock}
              title="没有等待中的调度任务"
              description="用 ctx.scheduler.runAfter / runAt 排任务，或在上面的表单里手动排一个。"
            />
          ) : (
            <>
              <div className="overflow-hidden rounded-xl border border-border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Function</TableHead>
                      <TableHead>Component</TableHead>
                      <TableHead>Next run</TableHead>
                      <TableHead>State</TableHead>
                      <TableHead>Args</TableHead>
                      <TableHead className="w-8" />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {rows.map((job) => (
                      <TableRow key={job._id}>
                        <TableCell className="font-mono text-xs">{job.udfPath}</TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          {job.component ?? "app"}
                        </TableCell>
                        <TableCell
                          className="text-xs"
                          title={formatTimestamp(nanosToMillis(job.nextTs))}
                        >
                          {formatRelativeTime(nanosToMillis(job.nextTs))}
                        </TableCell>
                        <TableCell>
                          <Badge variant="outline">{job.state?.type ?? "pending"}</Badge>
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground">
                          {scheduledArgs(job) === null ? (
                            "—"
                          ) : (
                            <details>
                              <summary className="cursor-pointer text-muted-foreground">
                                view
                              </summary>
                              <div className="mt-1 w-56">
                                <JsonBlock value={scheduledArgs(job)} maxHeight="8rem" />
                              </div>
                            </details>
                          )}
                        </TableCell>
                        <TableCell>
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label="取消调度"
                            title="取消调度"
                            disabled={busy}
                            onClick={() =>
                              void runAction(() => cancelJob({ jobId: job._id }))
                            }
                          >
                            <Trash2 />
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
              <Pagination
                page={page}
                hasPrevious={page > 0}
                hasNext={!jobs.data.isDone && rows.length > 0}
                onPrevious={() => setPage((value) => Math.max(0, value - 1))}
                onNext={() => setPage((value) => value + 1)}
              />
            </>
          )}
        </>
      ) : !crons.data ? (
        <TableSkeleton />
      ) : visibleCrons.length === 0 ? (
        <EmptyState
          icon={Repeat}
          title="没有周期任务"
          description="在 convex/crons.ts 里用 cronJobs() 定义后，这里会显示下次运行时间。"
        />
      ) : (
        <div className="overflow-hidden rounded-xl border border-border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Function</TableHead>
                <TableHead>Schedule</TableHead>
                <TableHead>Next run</TableHead>
                <TableHead>Last run</TableHead>
                <TableHead>Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visibleCrons.map((cron) => (
                <TableRow key={cron._id}>
                  <TableCell className="text-xs">{cron.name}</TableCell>
                  <TableCell className="font-mono text-xs">{cron.udfPath}</TableCell>
                  <TableCell className="max-w-48 truncate font-mono text-xs text-muted-foreground">
                    {JSON.stringify(cron.cronSpec?.cronSchedule ?? {})}
                  </TableCell>
                  <TableCell
                    className="text-xs"
                    title={formatTimestamp(nanosToMillis(cron.nextTs))}
                  >
                    {formatRelativeTime(nanosToMillis(cron.nextTs))}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {formatRelativeTime(nanosToMillis(cron.prevTs))}
                  </TableCell>
                  <TableCell>
                    <Badge
                      variant={
                        cron.lastRun?.status?.type === "err" ? "destructive" : "outline"
                      }
                    >
                      {cron.lastRun?.status?.type ?? "never"}
                    </Badge>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

      <ConfirmDialog
        open={cancelAllOpen}
        onOpenChange={setCancelAllOpen}
        title="取消所有等待中的任务？"
        description="只取消 pending / running 的调度任务；已经执行完成的历史记录保留。"
        confirmLabel="全部取消"
        destructive
        pending={busy}
        onConfirm={() =>
          runAction(() => cancelAll(componentId ? { componentId } : {})).then(() =>
            setCancelAllOpen(false),
          )
        }
      />
    </div>
  );
}

function ScheduleForm({
  functions,
  busy,
  onSchedule,
}: {
  functions: SchedulableFunction[];
  busy: boolean;
  onSchedule: (input: {
    path: string;
    args: string;
    runAt: number;
    kind: "Mutation" | "Action";
  }) => Promise<void>;
}) {
  const [path, setPath] = useState("");
  const [args, setArgs] = useState("{}");
  const [runAt, setRunAt] = useState(() => toDatetimeLocal(Date.now() + 5 * 60_000));
  const [formError, setFormError] = useState<string | null>(null);

  const selected = functions.find((fn) => fn.path === path);

  return (
    <section className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
      <div>
        <h3 className="text-sm font-semibold">Schedule a function</h3>
        <p className="text-xs text-muted-foreground">
          与 <code className="font-mono">ctx.scheduler.runAt</code> 使用同一条路径； 只有
          mutation / action 可以调度。
        </p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <div className="flex flex-col gap-1 xl:col-span-2">
          <Label htmlFor="schedule-path" className="text-xs text-muted-foreground">
            Function
          </Label>
          <select
            id="schedule-path"
            className="h-8 rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
            value={path}
            onChange={(event) => setPath(event.target.value)}
          >
            <option value="">Select a function</option>
            {functions.map((fn) => (
              <option key={fn.path} value={fn.path}>
                {fn.path} ({fn.kind})
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="schedule-run-at" className="text-xs text-muted-foreground">
            Run at
          </Label>
          <Input
            id="schedule-run-at"
            type="datetime-local"
            className="h-8"
            value={runAt}
            onChange={(event) => setRunAt(event.target.value)}
          />
        </div>
        <div className="flex items-end">
          <Button
            size="sm"
            disabled={!selected || busy}
            onClick={() => {
              setFormError(null);
              const timestamp = new Date(runAt).getTime();
              if (!selected) return;
              if (!Number.isFinite(timestamp) || timestamp <= Date.now()) {
                setFormError("Run at 必须是未来时间。");
                return;
              }
              void onSchedule({
                path: selected.path,
                args,
                runAt: timestamp,
                kind: selected.kind,
              }).catch((cause) => setFormError(errorMessage(cause)));
            }}
          >
            <Plus />
            排入队列
          </Button>
        </div>
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor="schedule-args" className="text-xs text-muted-foreground">
          Arguments (JSON)
        </Label>
        <Textarea
          id="schedule-args"
          className="thin-scrollbar min-h-24 font-mono text-xs"
          value={args}
          spellCheck={false}
          onChange={(event) => setArgs(event.target.value)}
        />
      </div>
      {formError ? <p className="text-sm text-destructive">{formError}</p> : null}
    </section>
  );
}

function scheduledArgs(job: { udfArgs?: unknown }): unknown {
  const raw = job.udfArgs;
  if (!raw) return null;
  try {
    let text: string;
    if (typeof raw === "string") {
      text = raw;
    } else if (raw instanceof ArrayBuffer) {
      text = new TextDecoder().decode(new Uint8Array(raw));
    } else if (raw instanceof Uint8Array) {
      text = new TextDecoder().decode(raw);
    } else if (Array.isArray(raw)) {
      text = new TextDecoder().decode(new Uint8Array(raw));
    } else {
      return null;
    }
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function toDatetimeLocal(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
