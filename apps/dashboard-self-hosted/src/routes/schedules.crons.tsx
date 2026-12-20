import { createFileRoute } from "@tanstack/react-router";
import { SchedulesPage, validateSchedulesSearch } from "@/components/schedules-page";

/** Official `/schedules/crons`: Cron Jobs list. */
export const Route = createFileRoute("/schedules/crons")({
  validateSearch: validateSchedulesSearch,
  component: SchedulesCronsRoute,
});

function SchedulesCronsRoute() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <SchedulesPage
      initialTab="crons"
      componentId={search.component ?? ""}
      onComponentChange={(next) =>
        void navigate({ search: next ? { component: next } : {} })
      }
    />
  );
}
