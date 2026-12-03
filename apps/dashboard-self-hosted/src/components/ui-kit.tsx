import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@vultro/ui/components/button";
import { Skeleton } from "@vultro/ui/components/skeleton";
import { stringifyJson } from "@/lib/format";
import { useI18n } from "@/lib/i18n";

/**
 * 一组跨页面复用的小组件。
 *
 * 它们只负责展示，不含业务请求；页面自己管理 cursor / 选中项等状态。
 */

/** 斑马纹 JSON 展示块；长内容内部滚动，不撑破布局。 */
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
      className={`thin-scrollbar overflow-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-xs leading-relaxed ${className}`}
      style={{ maxHeight }}
    >
      {stringifyJson(value)}
    </pre>
  );
}

/** 指标卡片。 */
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
    <div className="flex flex-col gap-1 rounded-xl border border-border bg-card p-4">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="text-2xl font-semibold tabular-nums">{value}</span>
      {hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
    </div>
  );
}

/** 分页控件：cursor 是偏移量字符串，这里只关心Previous / Next。 */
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

/** 表格首屏占位。 */
export function TableSkeleton({ rows = 8 }: { rows?: number }) {
  return (
    <div className="flex flex-col gap-2">
      {Array.from({ length: rows }, (_, index) => (
        <Skeleton key={index} className="h-8 w-full" />
      ))}
    </div>
  );
}

/** 页面级加载占位。 */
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
