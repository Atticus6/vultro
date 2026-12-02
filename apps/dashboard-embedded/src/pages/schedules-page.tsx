import { useCallback, useEffect, useRef, useState } from "react";
import { Badge } from "@vultro/ui/components/badge";
import { Button } from "@vultro/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@vultro/ui/components/card";
import type {
  CronJob,
  DashboardClient,
  ScheduledJob,
  ScheduledJobState,
} from "../lib/api";
import { errorMessage, formatDateTime, prettyJson } from "../lib/format";

interface SchedulesPageProps {
  client: DashboardClient;
  readOnly: boolean;
  refreshToken: number;
}

const PAGE_SIZE = 50;

const STATE_OPTIONS: Array<{ value: "" | ScheduledJobState; label: string }> = [
  { value: "", label: "全部状态" },
  { value: "pending", label: "待执行" },
  { value: "running", label: "执行中" },
  { value: "success", label: "成功" },
  { value: "error", label: "失败" },
  { value: "cancelled", label: "已取消" },
];

const STATE_VARIANT: Record<ScheduledJobState, "secondary" | "outline" | "destructive"> = {
  pending: "outline",
  running: "secondary",
  success: "secondary",
  error: "destructive",
  cancelled: "outline",
};

/**
 * 「计划任务」页：对应 `ctx.scheduler`。
 *
 * 展示 `runAfter` / `runAt` 创建的任务、执行状态和错误，并支持取消、立即执行、
 * 删除。任务由 Durable Object 的 alarm 在到点时执行；这里的「立即执行」走的是
 * 同一个执行路径，只是跳过等待。
 */
export function SchedulesPage({ client, readOnly, refreshToken }: SchedulesPageProps) {
  const [jobs, setJobs] = useState<ScheduledJob[]>([]);
  const [crons, setCrons] = useState<CronJob[]>([]);
  const [total, setTotal] = useState(0);
  const [state, setState] = useState<"" | ScheduledJobState>("");
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const loadRequest = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++loadRequest.current;
    const isCurrent = () => requestId === loadRequest.current;
    setLoading(true);
    try {
      const response = await client.schedules({
        ...(state ? { state } : {}),
        limit: PAGE_SIZE,
        offset,
      });
      if (!isCurrent()) return null;
      setJobs(response.jobs);
      setCrons(response.crons ?? []);
      setTotal(response.total);
      setError(null);
      return response;
    } catch (loadError) {
      if (!isCurrent()) return null;
      setError(errorMessage(loadError));
      return null;
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [client, offset, state]);

  useEffect(() => {
    void load();
  }, [load, refreshToken]);

  const act = async (job: ScheduledJob, action: "cancel" | "run" | "delete") => {
    if (action === "delete" && !window.confirm(`删除任务 ${job.id}？`)) return;
    if (action === "cancel" && !window.confirm(`取消任务 ${job.id}？`)) return;

    setBusyId(job.id);
    setError(null);
    try {
      if (action === "cancel") await client.cancelSchedule(job.id);
      else if (action === "run") await client.runSchedule(job.id);
      else await client.deleteSchedule(job.id);
      const response = await load();
      if (
        action === "delete" &&
        response &&
        response.total <= offset &&
        offset > 0
      ) {
        setOffset(Math.max(0, offset - PAGE_SIZE));
      }
    } catch (actionError) {
      setError(errorMessage(actionError));
    } finally {
      setBusyId(null);
    }
  };

  const pageNumber = Math.floor(offset / PAGE_SIZE) + 1;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <Card size="sm">
      <CardHeader className="gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle>计划任务</CardTitle>
            <CardDescription>
              共 {total} 个任务 · ctx.scheduler.runAfter / runAt
            </CardDescription>
          </div>
          <div className="flex items-center gap-2">
            <select
              value={state}
              onChange={(event) => {
                setOffset(0);
                setState(event.target.value as "" | ScheduledJobState);
              }}
              className="h-8 rounded-lg border border-input bg-transparent px-2 text-xs outline-none focus-visible:border-ring"
            >
              {STATE_OPTIONS.map((option) => (
                <option key={option.value || "all"} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            <Button variant="outline" size="sm" onClick={() => void load()}>
              刷新
            </Button>
          </div>
        </div>
      </CardHeader>

      <CardContent className="px-0">
        {error && (
          <div className="mx-3 mb-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {error}
          </div>
        )}

        <div className="max-w-full overflow-x-auto border-y border-border/60">
          <table className="w-full min-w-[860px] border-collapse text-left text-xs">
            <thead className="bg-muted/40 text-muted-foreground">
              <tr>
                <th className="w-44 px-3 py-2 font-medium">执行时间</th>
                <th className="w-24 px-3 py-2 font-medium">状态</th>
                <th className="px-3 py-2 font-medium">函数</th>
                <th className="w-24 px-3 py-2 font-medium">类型</th>
                <th className="w-20 px-3 py-2 font-medium">尝试</th>
                <th className="w-32 px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {loading && jobs.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-3 py-8 text-center text-muted-foreground">
                    加载中…
                  </td>
                </tr>
              ) : jobs.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-3 py-8 text-center text-muted-foreground">
                    没有计划任务
                  </td>
                </tr>
              ) : (
                jobs.map((job) => (
                  <tr key={job.id} className="border-t border-border/50 align-top">
                    <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">
                      {formatDateTime(job.runAt)}
                    </td>
                    <td className="px-3 py-2">
                      <Badge variant={STATE_VARIANT[job.state]}>{job.state}</Badge>
                    </td>
                    <td className="px-3 py-2">
                      <span className="font-mono">{job.path}</span>
                      {job.component && (
                        <Badge variant="outline" className="ml-2">
                          {job.component}
                        </Badge>
                      )}
                      <p
                        className="mt-1 max-w-[320px] truncate text-muted-foreground"
                        title={prettyJson(job.args)}
                      >
                        {prettyJson(job.args)}
                      </p>
                      {job.error && (
                        <p className="mt-1 max-w-[360px] truncate text-destructive" title={job.error}>
                          {job.error}
                        </p>
                      )}
                    </td>
                    <td className="px-3 py-2">
                      <Badge variant="outline">{job.kind}</Badge>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">
                      {job.attempts}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-right">
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => void act(job, "run")}
                        disabled={readOnly || job.state !== "pending" || busyId === job.id}
                      >
                        立即执行
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => void act(job, "cancel")}
                        disabled={readOnly || job.state !== "pending" || busyId === job.id}
                      >
                        取消
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => void act(job, "delete")}
                        disabled={readOnly || job.state === "running" || busyId === job.id}
                      >
                        删除
                      </Button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs text-muted-foreground">
          <span>
            第 {pageNumber} / {totalPages} 页
          </span>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="xs"
              onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
              disabled={offset === 0}
            >
              上一页
            </Button>
            <Button
              variant="outline"
              size="xs"
              onClick={() => setOffset(offset + PAGE_SIZE)}
              disabled={pageNumber >= totalPages}
            >
              下一页
            </Button>
          </div>
        </div>
      </CardContent>

      <CardHeader className="border-t border-border/60 pt-4">
        <CardTitle>Cron 任务</CardTitle>
        <CardDescription>
          来自 convex/crons.ts 的周期任务 · 共 {crons.length} 个
        </CardDescription>
      </CardHeader>
      <CardContent className="px-0">
        <div className="max-w-full overflow-x-auto border-y border-border/60">
          <table className="w-full min-w-[720px] border-collapse text-left text-xs">
            <thead className="bg-muted/40 text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">名称</th>
                <th className="px-3 py-2 font-medium">函数</th>
                <th className="w-64 px-3 py-2 font-medium">Schedule</th>
                <th className="w-44 px-3 py-2 font-medium">下次执行</th>
                <th className="w-44 px-3 py-2 font-medium">上次执行</th>
              </tr>
            </thead>
            <tbody>
              {crons.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-3 py-8 text-center text-muted-foreground">
                    还没有 cron 任务
                  </td>
                </tr>
              ) : (
                crons.map((cron) => (
                  <tr key={cron.name} className="border-t border-border/50 align-top">
                    <td className="px-3 py-2 font-medium">{cron.name}</td>
                    <td className="px-3 py-2 font-mono">{cron.path}</td>
                    <td className="px-3 py-2">
                      <span className="font-mono text-[11px]">
                        {JSON.stringify(cron.schedule)}
                      </span>
                      {cron.lastError && (
                        <p className="mt-1 truncate text-destructive" title={cron.lastError}>
                          {cron.lastError}
                        </p>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">
                      {formatDateTime(cron.nextRun)}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">
                      {cron.lastRun ? formatDateTime(cron.lastRun) : "-"}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </CardContent>
    </Card>
  );
}
