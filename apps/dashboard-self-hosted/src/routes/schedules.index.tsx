import { createFileRoute, redirect } from "@tanstack/react-router";
import { validateSchedulesSearch } from "@/components/schedules-page";

/**
 * `/schedules` compatibility entry.
 *
 * The official dashboard has no such path; the actual tabs are `/schedules/functions` and
 * `/schedules/crons`; this redirect keeps old links working.
 */
export const Route = createFileRoute("/schedules/")({
  validateSearch: validateSchedulesSearch,
  beforeLoad: ({ search }) => {
    throw redirect({
      to: "/schedules/functions",
      search: search.component ? { component: search.component } : {},
    });
  },
});
