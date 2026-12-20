import { createFileRoute } from "@tanstack/react-router";
import { SchedulesPage, validateSchedulesSearch } from "@/components/schedules-page";

/** Official `/schedules/functions`: Scheduled Functions list. */
export const Route = createFileRoute("/schedules/functions")({
  validateSearch: validateSchedulesSearch,
  component: SchedulesFunctionsRoute,
});

function SchedulesFunctionsRoute() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <SchedulesPage
      initialTab="scheduled"
      componentId={search.component ?? ""}
      onComponentChange={(next) =>
        void navigate({ search: next ? { component: next } : {} })
      }
    />
  );
}
