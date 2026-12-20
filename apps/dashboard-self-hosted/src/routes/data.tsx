import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/data")({
  validateSearch: (
    search: Record<string, unknown>,
  ): { table?: string; component?: string } => ({
    table: typeof search.table === "string" ? search.table : undefined,
    component: typeof search.component === "string" ? search.component : undefined,
  }),
});
