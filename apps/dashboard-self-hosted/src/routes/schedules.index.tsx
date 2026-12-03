import { createFileRoute, redirect } from "@tanstack/react-router";
import { validateSchedulesSearch } from "@/components/schedules-page";

/**
 * `/schedules` 兼容入口。
 *
 * 官方没有这个路径，实际 Tab 位于 `/schedules/functions` 与
 * `/schedules/crons`；保留重定向避免旧链接失效。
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
