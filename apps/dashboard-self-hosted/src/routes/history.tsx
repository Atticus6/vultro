import { useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { CalendarDays } from "lucide-react";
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
import { PageBody, PageHeader } from "@/components/app-shell";
import { JsonBlock, PageSkeleton } from "@/components/ui-kit";
import { useSystemQuery } from "@/lib/deployment";
import { formatTimestamp, shortId } from "@/lib/format";
import type { DeploymentEvent, PaginatedDeploymentEvents } from "@/lib/system-types";

/**
 * History 页。
 *
 * 对齐官方 Deployment History：日期范围 + 事件时间线（An admin / a document /
 * 相对时间），点击事件查看详情。分页复用 `paginatedDeploymentEvents`。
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

/** 事件句子的动词与介词，与官方文案一致。 */
function eventParts(event: DeploymentEvent): {
  verb: string;
  preposition: string;
  table: string;
  component: string;
} {
  const verb =
    event.action === "add_documents"
      ? "added"
      : event.action === "delete_documents"
        ? "deleted"
        : "updated";
  const preposition =
    event.action === "add_documents"
      ? "to"
      : event.action === "delete_documents"
        ? "from"
        : "in";
  return {
    verb,
    preposition,
    table: event.metadata.table ?? "a table",
    component: event.metadata.component
      ? ` in component ${event.metadata.component}`
      : "",
  };
}

function eventSentence(event: DeploymentEvent): string {
  const parts = eventParts(event);
  return `An admin ${parts.verb} a document ${parts.preposition} ${parts.table}${parts.component}`;
}

/** 官方 History 使用英文相对时间，例如 “1 hour ago”。 */
function relativeTimeEn(ms: number): string {
  const diff = Date.now() - ms;
  const minutes = Math.max(1, Math.round(diff / 60_000));
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

/** 官方默认展示最近 7 天；日期按本地时区取 yyyy-mm-dd。 */
function isoDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function defaultRange(): { from: string; to: string } {
  const now = new Date();
  const start = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  return { from: isoDate(start), to: isoDate(now) };
}

function formatRangeDate(value: string): string {
  return new Date(`${value}T00:00:00`).toLocaleDateString("en-US", {
    month: "short",
    day: "2-digit",
    year: "numeric",
  });
}

function HistoryPage() {
  const [page, setPage] = useState(0);
  const initialRange = useMemo(defaultRange, []);
  const [from, setFrom] = useState(initialRange.from);
  const [to, setTo] = useState(initialRange.to);
  const [draftFrom, setDraftFrom] = useState(initialRange.from);
  const [draftTo, setDraftTo] = useState(initialRange.to);
  const [rangeOpen, setRangeOpen] = useState(false);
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

  const rows = history?.page ?? [];
  const rangeLabel = `${from ? formatRangeDate(from) : "…"} – ${
    to ? formatRangeDate(to) : "…"
  }`;

  if (!history) return <PageSkeleton />;

  return (
    <>
      <PageHeader title="Deployment History" />
      <PageBody>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => setRangeOpen(true)}>
            <CalendarDays />
            {rangeLabel}
          </Button>
        </div>

        <div className="max-h-[calc(100dvh-11rem)] max-w-6xl overflow-y-auto rounded-xl border border-border dark:border-white/20">
          {rows.length === 0 ? (
            <div className="p-10 text-center text-sm text-muted-foreground">
              No deployment history matches the current range.
            </div>
          ) : (
            <div className="flex flex-col divide-y divide-border">
              {rows.map((event) => {
                const parts = eventParts(event);
                return (
                  <button
                    key={event._id}
                    type="button"
                    className="flex items-center justify-between gap-4 px-5 py-3 text-left hover:bg-muted/50"
                    onClick={() => setSelectedEvent(event)}
                  >
                    <span className="min-w-0 truncate text-sm">
                      An admin {parts.verb}{" "}
                      <span className="underline underline-offset-4 decoration-muted-foreground/50">
                        a document
                      </span>{" "}
                      {parts.preposition}{" "}
                      <span className="font-semibold">{parts.table}</span>
                      {parts.component ? (
                        <span className="text-muted-foreground">{parts.component}</span>
                      ) : null}
                    </span>
                    <span
                      className="shrink-0 text-xs text-muted-foreground"
                      title={formatTimestamp(event._creationTime)}
                    >
                      {relativeTimeEn(event._creationTime)}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </PageBody>

      <Dialog open={rangeOpen} onOpenChange={setRangeOpen}>
        <DialogContent className="w-[min(30rem,calc(100vw-2rem))]">
          <DialogHeader>
            <DialogTitle>Date range</DialogTitle>
            <DialogDescription>
              Filter deployment history by creation time.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-wrap gap-2">
            {[
              [1, "24 hours"],
              [7, "7 days"],
              [30, "30 days"],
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
                  const format = (date: Date) => date.toISOString().slice(0, 10);
                  setDraftFrom(format(start));
                  setDraftTo(format(now));
                }}
              >
                {label}
              </Button>
            ))}
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              From
              <Input
                type="date"
                value={draftFrom}
                onChange={(event) => setDraftFrom(event.target.value)}
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              To
              <Input
                type="date"
                value={draftTo}
                onChange={(event) => setDraftTo(event.target.value)}
              />
            </label>
          </div>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => {
                setDraftFrom("");
                setDraftTo("");
              }}
            >
              Clear
            </Button>
            <Button
              onClick={() => {
                setFrom(draftFrom);
                setTo(draftTo);
                setPage(0);
                setRangeOpen(false);
              }}
            >
              Apply
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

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
              {selectedEvent ? eventSentence(selectedEvent) : ""}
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
                <span className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Action</span>
                  <span className="font-mono text-xs">{selectedEvent.action}</span>
                </span>
              </div>
              <div className="flex flex-col gap-1">
                <span className="text-xs text-muted-foreground">Document IDs</span>
                <JsonBlock
                  value={(selectedEvent.metadata.document_ids ?? []).map((id) =>
                    shortId(id),
                  )}
                  maxHeight="10rem"
                />
              </div>
              <JsonBlock value={selectedEvent} maxHeight="16rem" />
            </div>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setSelectedEvent(null)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
