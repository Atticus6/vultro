import { createFileRoute } from "@tanstack/react-router";

/** Settings → Custom Domains：官方在本地部署中禁用。 */
export const Route = createFileRoute("/settings/custom-domains")({
  component: Unavailable,
});

function Unavailable() {
  return (
    <section className="rounded-xl border border-border bg-card p-6">
      <h3 className="text-lg font-semibold">Custom Domains</h3>
      <p className="mt-2 text-sm text-muted-foreground">
        The Custom Domains feature is not available in local deployments.
      </p>
    </section>
  );
}
