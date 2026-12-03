import { useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { History, Search } from "lucide-react";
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
import { EmptyState, PageBody, PageHeader } from "@/components/app-shell";
import { PageSkeleton, Pagination } from "@/components/ui-kit";
import { useSystemQuery } from "@/lib/deployment";
import { formatRelativeTime, formatTimestamp, shortId } from "@/lib/format";
import type { DeploymentEvent, PaginatedDeploymentEvents } from "@/lib/system-types";
import { JsonBlock } from "@/components/ui-kit";

/**
 * History 页。
 *
 * 部署的写入历史（insert / update / delete）由核心的 commit log 提供，
 * 这里通过 `paginatedDeploymentEvents` 分页展示，并支持按日期过滤。
 * 每条事件只带表名与文档 ID；完整的字段 diff 需要在 Data 页打开对应
 * 文档查看。
 */
export const Route = createFileRoute("/history")({
  component: HistoryPage,
});

const PAGE_SIZE = 50;

function startOfDayMs(value: string): number | undefined {
  if (!value) return undefined;
  const parsed = new Date(`${value}T00:00:00`).getTime();
  return Number.isFinite(parsed) ? parsed : undefined;
}

function endOfDayMs(value: string): number | undefined {
  if (!value) return undefined;
  const parsed = new Date(`${value}T23:59:59.999`).getTime();
  return Number.isFinite(parsed) ? parsed : undefined;
}

function actionVariant(action: string): "secondary" | "destructive" | "outline" {
  if (action === "add_documents") return "secondary";
  if (action === "delete_documents") return "destructive";
  return "outline";
}

function HistoryPage() {
  const [page, setPage] = useState(0);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [search, setSearch] = useState("");
  const [selectedEvent, setSelectedEvent] = useState<DeploymentEvent | null>(null);

  const filters = useMemo(() => {
    const value: Record<string, number> = {};
    const minDate = startOfDayMs(from);
    const maxDate = endOfDayMs(to);
    if (minDate !== undefined) value.minDate = minDate;
    if (maxDate !== undefined) value.maxDate = maxDate;
    return value;
  }, [from, to]);

  const history = useSystemQuery<PaginatedDeploymentEvents>(
    "_system/frontend/paginatedDeploymentEvents:default",
    {
      paginationOpts: { numItems: PAGE_SIZE, cursor: String(page * PAGE_SIZE) },
      ...(Object.keys(filters).length > 0 ? { filters } : {}),
    },
  );

  const rows = useMemo(() => {
    const query = search.trim().toLowerCase();
    const all = history?.page ?? [];
    if (!query) return all;
    return all.filter((event) =>
      [event.action, event.metadata.table ?? "", event.metadata.component ?? ""]
        .join(" ")
        .toLowerCase()
        .includes(query),
    );
  }, [history?.page, search]);

  if (!history) return <PageSkeleton />;

  return (
    <>
      <PageHeader
        icon={History}
        title="History"
        description="文档写入历史（insert / update / delete）"
      />
      <PageBody>
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex items-center gap-1">
            {[
              [1, "24 小时"],
              [7, "7 天"],
              [30, "30 天"],
            ].map(([days, label]) => (
              <Button
                key={days}
                variant="outline"
                size="sm"
                onClick={() => {
                  const now = new Date();
                  const start = new Date(
                    now.getTime() - (days as number) * 24 * 60 * 60 * 1000,
                  );
                  const toDate = (date: Date) => date.toISOString().slice(0, 10);
                  setFrom(toDate(start));
                  setTo(toDate(now));
                  setPage(0);
                }}
              >
                {label}
              </Button>
            ))}
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setFrom("");
                setTo("");
                setPage(0);
              }}
            >
              All time
            </Button>
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="history-from" className="text-xs text-muted-foreground">
              从
            </label>
            <Input
              id="history-from"
              type="date"
              className="h-8 w-36"
              value={from}
              onChange={(event) => {
                setFrom(event.target.value);
                setPage(0);
              }}
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="history-to" className="text-xs text-muted-foreground">
              到
            </label>
            <Input
              id="history-to"
              type="date"
              className="h-8 w-36"
              value={to}
              onChange={(event) => {
                setTo(event.target.value);
                setPage(0);
              }}
            />
          </div>
          {from || to ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setFrom("");
                setTo("");
                setPage(0);
              }}
            >
              清除日期
            </Button>
          ) : null}
          <div className="relative ml-auto w-full sm:w-64">
            <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              className="h-8 pl-7"
              placeholder="搜索表 / 动作"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
        </div>

        {rows.length === 0 ? (
          <EmptyState
            icon={History}
            title={search || from || to ? "没有匹配的历史记录" : "还没有写入历史"}
            description={
              search || from || to
                ? "调整日期范围或搜索关键词。"
                : "应用写入文档后，这里会记录每次 insert / update / delete。"
            }
          />
        ) : (
          <>
            <div className="overflow-hidden rounded-xl border border-border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Time</TableHead>
                    <TableHead>When</TableHead>
                    <TableHead>Action</TableHead>
                    <TableHead>Table</TableHead>
                    <TableHead>Component</TableHead>
                    <TableHead>Document</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((event) => (
                    <TableRow
                      key={event._id}
                      className="cursor-pointer"
                      onClick={() => setSelectedEvent(event)}
                    >
                      <TableCell className="text-xs text-muted-foreground">
                        {formatTimestamp(event._creationTime)}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {formatRelativeTime(event._creationTime)}
                      </TableCell>
                      <TableCell>
                        <Badge variant={actionVariant(event.action)}>
                          {event.action}
                        </Badge>
                      </TableCell>
                      <TableCell className="font-mono text-xs">
                        {event.metadata.table ?? "—"}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {event.metadata.component ?? "app"}
                      </TableCell>
                      <TableCell className="font-mono text-xs">
                        {(event.metadata.document_ids ?? []).map((id) => (
                          <span key={id} title={id}>
                            {shortId(id)}
                          </span>
                        ))}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            <Pagination
              page={page}
              hasPrevious={page > 0}
              hasNext={!history.isDone && rows.length > 0}
              onPrevious={() => setPage((value) => Math.max(0, value - 1))}
              onNext={() => setPage((value) => value + 1)}
            />
          </>
        )}
      </PageBody>

      <Dialog
        open={selectedEvent !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedEvent(null);
        }}
      >
        <DialogContent className="w-[min(42rem,calc(100vw-2rem))]">
          <DialogHeader>
            <DialogTitle>Deployment event</DialogTitle>
            <DialogDescription>
              {selectedEvent
                ? `${selectedEvent.action} · ${selectedEvent.metadata.table ?? "unknown table"}`
                : ""}
            </DialogDescription>
          </DialogHeader>
          {selectedEvent ? (
            <div className="flex flex-col gap-3 text-sm">
              <div className="grid gap-2 sm:grid-cols-2">
                <span className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Time</span>
                  <span>{formatTimestamp(selectedEvent._creationTime)}</span>
                </span>
                <span className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Action</span>
                  <span className="font-mono text-xs">{selectedEvent.action}</span>
                </span>
                <span className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Table</span>
                  <span className="font-mono text-xs">
                    {selectedEvent.metadata.table ?? "—"}
                  </span>
                </span>
                <span className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Component</span>
                  <span className="font-mono text-xs">
                    {selectedEvent.metadata.component ?? "app"}
                  </span>
                </span>
              </div>
              <div className="flex flex-col gap-1">
                <span className="text-xs text-muted-foreground">Document IDs</span>
                <JsonBlock
                  value={selectedEvent.metadata.document_ids ?? []}
                  maxHeight="10rem"
                />
              </div>
              <div className="flex flex-col gap-1">
                <span className="text-xs text-muted-foreground">Raw event</span>
                <JsonBlock value={selectedEvent} maxHeight="16rem" />
              </div>
            </div>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setSelectedEvent(null)}>
              关闭
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
