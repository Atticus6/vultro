import { createFileRoute } from "@tanstack/react-router";
import { useI18n } from "@/lib/i18n";

/** Settings → Project Usage: disabled for local deployments in the official UI (external link). */
export const Route = createFileRoute("/settings/project-usage")({
  component: Unavailable,
});

function Unavailable() {
  const { t } = useI18n();
  return (
    <section className="border border-border bg-card p-6">
      <h3 className="text-base font-bold">
        {t("settings.unavailable.projectUsage.title")}
      </h3>
      <p className="mt-2 text-sm text-muted-foreground">
        {t("settings.unavailable.projectUsage.description")}
      </p>
    </section>
  );
}
