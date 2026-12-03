import { createFileRoute } from "@tanstack/react-router";
import { useI18n } from "@/lib/i18n";

/** Settings → Custom Domains：官方在本地部署中禁用。 */
export const Route = createFileRoute("/settings/custom-domains")({
  component: Unavailable,
});

function Unavailable() {
  const { t } = useI18n();
  return (
    <section className="rounded-xl border border-border bg-card p-6">
      <h3 className="text-lg font-semibold">
        {t("settings.unavailable.customDomains.title")}
      </h3>
      <p className="mt-2 text-sm text-muted-foreground">
        {t("settings.unavailable.customDomains.description")}
      </p>
    </section>
  );
}
