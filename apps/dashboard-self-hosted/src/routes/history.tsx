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
import { formatRelativeTime, formatTimestamp, shortId } from "@/lib/format";
import { useI18n } from "@/lib/i18n";
import { translate, type Locale } from "@/lib/i18n/messages";
import type { DeploymentEvent, PaginatedDeploymentEvents } from "@/lib/system-types";

/**
 * History page.
 *
 * Aligned with official Deployment History: date range + event timeline (An admin / a document /
 * relative time); click an event for details. Pagination reuses `paginatedDeploymentEvents`.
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

/** Action of the event sentence, matching the official copy. */
function eventPartKeys(event: DeploymentEvent): {
  sentence: "events.added" | "events.deleted" | "events.updated";
  table: string;
  component: string;
} {
  const sentence =
    event.action === "add_documents"
      ? "events.added"
      : event.action === "delete_documents"
        ? "events.deleted"
        : "events.updated";
  return {
    sentence,
    table: event.metadata.table ?? "",
    component: event.metadata.component ?? "",
  };
}

function eventSentence(event: DeploymentEvent, locale: Locale): string {
  const parts = eventPartKeys(event);
  const table = parts.table || translate(locale, "events.tableFallback");
  const sentence = translate(locale, parts.sentence, { table });
  return parts.component
    ? sentence + translate(locale, "events.component", { component: parts.component })
    : sentence;
}

/** The official UI shows the last 7 days by default; dates are yyyy-mm-dd in local time. */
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

function formatRangeDate(value: string, locale: Locale): string {
  return new Date(`${value}T00:00:00`).toLocaleDateString(
    locale === "zh" ? "zh-CN" : "en-US",
    {
      month: "short",
      day: "2-digit",
      year: "numeric",
    },
  );
}

function HistoryPage() {
  const { t, locale } = useI18n();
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
  const rangeLabel = `${from ? formatRangeDate(from, locale) : "…"} – ${
    to ? formatRangeDate(to, locale) : "…"
  }`;

  if (!history) return <PageSkeleton />;

  return (
    <>
      <PageHeader title={t("history.title")} />
      <PageBody wide>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => setRangeOpen(true)}>
            <CalendarDays />
            {rangeLabel}
          </Button>
        </div>

        <div className="max-h-[calc(100dvh-11rem)] max-w-6xl overflow-y-auto rounded-lg border border-border dark:border-white/20">
          {rows.length === 0 ? (
            <div className="p-10 text-center text-sm text-muted-foreground">
              {t("history.empty")}
            </div>
          ) : (
            <div className="flex flex-col divide-y divide-border">
              {rows.map((event) => {
                const parts = eventPartKeys(event);
                const table = parts.table || t("events.tableFallback");
                return (
                  <button
                    key={event._id}
                    type="button"
                    className="flex items-center justify-between gap-4 px-5 py-3 text-left hover:bg-muted/50"
                    onClick={() => setSelectedEvent(event)}
                  >
                    <span className="min-w-0 truncate text-sm">
                      {(() => {
                        const sentence = t(parts.sentence, { table });
                        const [before, after = ""] = sentence.split(table);
                        return (
                          <>
                            {before}
                            <span className="underline underline-offset-4 decoration-muted-foreground/50">
                              {table}
                            </span>
                            {after}
                          </>
                        );
                      })()}
                      {parts.component
                        ? t("events.component", { component: parts.component })
                        : null}
                    </span>
                    <span
                      className="shrink-0 text-xs text-muted-foreground"
                      title={formatTimestamp(event._creationTime)}
                    >
                      {formatRelativeTime(event._creationTime, locale)}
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
            <DialogTitle>{t("history.rangeTitle")}</DialogTitle>
            <DialogDescription>{t("history.rangeDescription")}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-wrap gap-2">
            {[
              [1, t("history.range24Hours")],
              [7, t("history.range7Days")],
              [30, t("history.range30Days")],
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
              {t("history.from")}
              <Input
                type="date"
                value={draftFrom}
                onChange={(event) => setDraftFrom(event.target.value)}
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              {t("history.to")}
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
              {t("history.clear")}
            </Button>
            <Button
              onClick={() => {
                setFrom(draftFrom);
                setTo(draftTo);
                setPage(0);
                setRangeOpen(false);
              }}
            >
              {t("history.apply")}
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
            <DialogTitle>{t("history.eventTitle")}</DialogTitle>
            <DialogDescription>
              {selectedEvent ? eventSentence(selectedEvent, locale) : ""}
            </DialogDescription>
          </DialogHeader>
          {selectedEvent ? (
            <div className="flex flex-col gap-3 text-sm">
              <div className="grid gap-2 sm:grid-cols-2">
                <span className="flex justify-between gap-2">
                  <span className="text-muted-foreground">{t("history.time")}</span>
                  <span>{formatTimestamp(selectedEvent._creationTime)}</span>
                </span>
                <span className="flex justify-between gap-2">
                  <span className="text-muted-foreground">{t("history.table")}</span>
                  <span className="font-mono text-xs">
                    {selectedEvent.metadata.table ?? "—"}
                  </span>
                </span>
                <span className="flex justify-between gap-2">
                  <span className="text-muted-foreground">{t("history.component")}</span>
                  <span className="font-mono text-xs">
                    {selectedEvent.metadata.component ?? t("history.app")}
                  </span>
                </span>
                <span className="flex justify-between gap-2">
                  <span className="text-muted-foreground">{t("history.action")}</span>
                  <span className="font-mono text-xs">{selectedEvent.action}</span>
                </span>
              </div>
              <div className="flex flex-col gap-1">
                <span className="text-xs text-muted-foreground">
                  {t("history.documentIds")}
                </span>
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
              {t("common.close")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
