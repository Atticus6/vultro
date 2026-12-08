import { CalendarClock } from "lucide-react";
import { PageBody, PageHeader } from "@/components/app-shell";
import { ComponentSelector } from "@/components/component-selector";
import { SchedulesView, type SchedulesTab } from "@/components/schedules-view";
import { useI18n } from "@/lib/i18n";

/**
 * Shared page for the two official Schedules sub-routes.
 *
 * The official dashboard uses `/schedules/functions` and `/schedules/crons`; both share
 * the same component selector and page header and only switch the inner tab.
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

/** Validate the `?component=` query param supported by the official Schedules routes. */
export function validateSchedulesSearch(search: Record<string, unknown>): {
  component?: string;
} {
  return {
    component: typeof search.component === "string" ? search.component : undefined,
  };
}
