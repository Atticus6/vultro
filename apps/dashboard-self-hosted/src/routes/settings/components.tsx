import { SettingsCard } from "@vultro/dashboard-ui";
import { createFileRoute } from "@tanstack/react-router";
import { Trash2 } from "lucide-react";
import { Button } from "@vultro/ui/components/button";
import { useSystemQuery } from "@/lib/deployment";
import { useI18n } from "@/lib/i18n";
import { useDeploymentSettingsHost } from "@/lib/settings-host";

/**
 * Settings → Components。
 *
 * Official card: description (convex.config.ts + Learn more) + component path list +
 * disabled Delete. Vultro mounts components at build time, so the dashboard cannot unload them dynamically.
 */
export const Route = createFileRoute("/settings/components")({
  component: ComponentsSettings,
});

interface ComponentInfo {
  id: string;
  name: string;
  path: string;
}

function ComponentsSettings() {
  const host = useDeploymentSettingsHost();
  const { t } = useI18n();
  const components = useSystemQuery<ComponentInfo[]>("_system/frontend/components:list");

  if (host?.components) return <>{host.components}</>;

  return (
    <SettingsCard>
      <h3 className="text-section-title">{t("settings.components.title")}</h3>
      <p className="mt-2 max-w-prose text-sm text-muted-foreground">
        {t("settings.components.descriptionBefore")}{" "}
        <code className="font-mono">convex.config.ts</code>{" "}
        {t("settings.components.descriptionAfter")}{" "}
        <a
          className="text-primary underline-offset-4 hover:underline"
          href="https://docs.convex.dev/components"
          target="_blank"
          rel="noreferrer"
        >
          {t("settings.components.learnMore")}
        </a>
      </p>
      <div className="mt-4 flex flex-col">
        {(components ?? []).map((component) => (
          <div
            key={component.id}
            className="flex items-center justify-between gap-3 border-b border-border py-3 last:border-b-0"
          >
            <span className="font-mono text-sm">{component.path}</span>
            <Button
              variant="ghost"
              size="sm"
              aria-label={t("settings.components.deleteAria", {
                name: component.name,
              })}
              className="text-destructive opacity-60"
              disabled
              title={t("settings.components.deleteTitle")}
            >
              <Trash2 />
              {t("common.delete")}
            </Button>
          </div>
        ))}
        {components && components.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            {t("settings.components.none")}
          </p>
        ) : null}
      </div>
    </SettingsCard>
  );
}
