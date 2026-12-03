import { createFileRoute } from "@tanstack/react-router";

/** Settings → Project Usage：官方在本地部署中禁用（外部链接）。 */
export const Route = createFileRoute("/settings/project-usage")({
  component: Unavailable,
});

function Unavailable() {
  return (
    <section className="rounded-xl border border-border bg-card p-6">
      <h3 className="text-lg font-semibold">Project Usage</h3>
      <p className="mt-2 text-sm text-muted-foreground">
        Project Usage is managed in Convex Cloud and is not available in local
        deployments.
      </p>
    </section>
  );
}
