import { createFileRoute } from "@tanstack/react-router";
import { ExternalLink } from "lucide-react";
import { useSystemQuery } from "@/lib/deployment";
import { useI18n } from "@/lib/i18n";

/**
 * Settings → Authentication。
 *
 * Official card: Authentication Configuration + centred no-provider copy +
 * Learn more about authentication。
 */
export const Route = createFileRoute("/settings/authentication")({
  component: AuthenticationSettings,
});

function AuthenticationSettings() {
  const { t } = useI18n();
  const providers = useSystemQuery<unknown[]>(
    "_system/frontend/listAuthProviders:default",
  );

  return (
    <section className="border border-border bg-card p-6">
      <h3 className="text-base font-bold">{t("settings.auth.title")}</h3>
      <div className="mt-4 flex flex-col items-center gap-2 py-8 text-center">
        {providers && providers.length > 0 ? (
          providers.map((provider, index) => (
            <div
              key={index}
              className="w-full rounded-lg border border-border p-2 font-mono text-xs"
            >
              {JSON.stringify(provider)}
            </div>
          ))
        ) : (
          <p className="text-sm text-muted-foreground">{t("settings.auth.empty")}</p>
        )}
        <a
          href="https://docs.convex.dev/auth"
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 text-sm text-primary underline-offset-4 hover:underline"
        >
          {t("settings.auth.learnMore")}
          <ExternalLink className="size-3.5" />
        </a>
      </div>
    </section>
  );
}
