import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@vultro/ui/components/button";
import { Skeleton } from "@vultro/ui/components/skeleton";
import { stringifyJson } from "@/lib/format";
import { useI18n } from "@/lib/i18n";

/**
 * A set of small components reused across pages.
 *
 * They only render and never fetch; pages own cursor / selection state themselves.
 */

/** Zebra-striped JSON block; long content scrolls inside so the layout is not broken. */
export function JsonBlock({
  value,
  className = "",
  maxHeight = "24rem",
}: {
  value: unknown;
  className?: string;
  maxHeight?: string;
}) {
  return (
    <pre
      className={`thin-scrollbar overflow-auto rounded-sm border border-border bg-muted/40 p-3 font-mono text-xs leading-relaxed ${className}`}
      style={{ maxHeight }}
    >
      {stringifyJson(value)}
    </pre>
  );
}

/** Metric card. */
export function StatCard({
  label,
  value,
  hint,
}: {
  label: string;
  value: React.ReactNode;
  hint?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1 border border-border bg-card p-4">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="text-2xl font-semibold tabular-nums">{value}</span>
      {hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
    </div>
  );
}

/** Pagination control: cursor is an offset string; only Previous / Next matter here. */
export function Pagination({
  page,
  hasPrevious,
  hasNext,
  onPrevious,
  onNext,
  total,
}: {
  page: number;
  hasPrevious: boolean;
  hasNext: boolean;
  onPrevious: () => void;
  onNext: () => void;
  total?: number;
}) {
  const { t } = useI18n();
  return (
    <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
      <span>
        {t("pagination.page", { page: page + 1 })}
        {typeof total === "number"
          ? t("pagination.total", { total: total.toLocaleString() })
          : ""}
      </span>
      <div className="flex items-center gap-1">
        <Button variant="outline" size="sm" disabled={!hasPrevious} onClick={onPrevious}>
          <ChevronLeft />
          {t("pagination.previous")}
        </Button>
        <Button variant="outline" size="sm" disabled={!hasNext} onClick={onNext}>
          {t("pagination.next")}
          <ChevronRight />
        </Button>
      </div>
    </div>
  );
}

/** Table skeleton for first load. */
export function TableSkeleton({ rows = 8 }: { rows?: number }) {
  return (
    <div className="flex flex-col gap-2">
      {Array.from({ length: rows }, (_, index) => (
        <Skeleton key={index} className="h-8 w-full" />
      ))}
    </div>
  );
}

/** Page-level loading placeholder. */
export function PageSkeleton() {
  return (
    <div className="flex flex-col gap-4 p-4 sm:p-6">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 4 }, (_, index) => (
          <Skeleton key={index} className="h-24 w-full" />
        ))}
      </div>
      <Skeleton className="h-64 w-full" />
    </div>
  );
}
