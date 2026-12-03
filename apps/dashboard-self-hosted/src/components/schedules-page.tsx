import { CalendarClock } from "lucide-react";
import { PageBody, PageHeader } from "@/components/app-shell";
import { ComponentSelector } from "@/components/component-selector";
import { SchedulesView, type SchedulesTab } from "@/components/schedules-view";
import { useI18n } from "@/lib/i18n";

/**
 * Schedules 两个官方子路由的共享页面。
 *
 * 官方 dashboard 的路由是 `/schedules/functions` 和 `/schedules/crons`；
 * 两者共用同一个组件选择器与页头，只切换内部 Tab。
 */
export function SchedulesPage({
  componentId,
  onComponentChange,
  initialTab,
}: {
  componentId: string;
  onComponentChange: (next: string) => void;
  initialTab: SchedulesTab;
}) {
  const { t } = useI18n();
  return (
    <>
      <PageHeader
        icon={CalendarClock}
        title={t("schedules.title")}
        accessory={
          <ComponentSelector
            value={componentId}
            onChange={onComponentChange}
            className="w-56"
          />
        }
      />
      <PageBody>
        <SchedulesView componentId={componentId} initialTab={initialTab} />
      </PageBody>
    </>
  );
}

/** 校验官方 Schedules 路由支持的 `?component=` 查询参数。 */
export function validateSchedulesSearch(search: Record<string, unknown>): {
  component?: string;
} {
  return {
    component: typeof search.component === "string" ? search.component : undefined,
  };
}
