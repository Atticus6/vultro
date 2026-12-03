import { createFileRoute } from "@tanstack/react-router";
import { CalendarClock } from "lucide-react";
import { PageBody, PageHeader } from "@/components/app-shell";
import { SchedulesView } from "@/components/schedules-view";

/**
 * Schedules 页。
 *
 * 与 Functions 分开，对应官方 dashboard 的侧边栏结构：Function 页只负责
 * 浏览 / 运行函数，调度任务和 cron 有独立入口和取消能力。
 */
export const Route = createFileRoute("/schedules")({
  component: SchedulesPage,
});

function SchedulesPage() {
  return (
    <>
      <PageHeader
        icon={CalendarClock}
        title="Schedules"
        description="等待执行的 mutation / action，以及 convex/crons.ts 的周期任务"
      />
      <PageBody>
        <SchedulesView />
      </PageBody>
    </>
  );
}
