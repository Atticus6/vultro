import { createFileRoute } from "@tanstack/react-router";

/** Settings → Backup & Restore：官方在本地部署中禁用。 */
export const Route = createFileRoute("/settings/backup-restore")({
  component: Unavailable,
});

function Unavailable() {
  return (
    <section className="rounded-xl border border-border bg-card p-6">
      <h3 className="text-lg font-semibold">Backup &amp; Restore</h3>
      <p className="mt-2 text-sm text-muted-foreground">
        The Backup &amp; Restore feature is not available in local deployments.
      </p>
    </section>
  );
}
