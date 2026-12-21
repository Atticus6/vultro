import { useState, type FormEvent } from "react";
import { Eye, EyeOff, LogIn } from "lucide-react";
import { Alert, AlertDescription } from "@vultro/ui/components/alert";
import { Button } from "@vultro/ui/components/button";
import { Input } from "@vultro/ui/components/input";
import { FormField, ProductMark, SettingsCard } from "@vultro/dashboard-ui";
import { LanguageToggle } from "@/components/language-toggle";
import { isLocalDeploymentUrl } from "@/lib/api";
import { useDeployment } from "@/lib/deployment";
import { useI18n } from "@/lib/i18n";

/**
 * Login page.
 *
 * The official self-hosted dashboard asks for "Deployment URL + Admin Key"; this page keeps
 * the same mental model and uses the same card / form primitives as the hosted console.
 *
 * 1. the URL may omit `http://`, so local debugging can just use `localhost:8787/v1`;
 * 2. on failure the user input is kept and only an error is shown, never a cleared form.
 */
export function LoginPage() {
  const { connect, error, status } = useDeployment();
  const { t } = useI18n();
  const [deploymentUrl, setDeploymentUrl] = useState("");
  const [adminKey, setAdminKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const checking = status === "checking" || submitting;
  const canSubmit =
    deploymentUrl.trim().length > 0 &&
    (adminKey.trim().length > 0 || isLocalDeploymentUrl(deploymentUrl));

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit || checking) return;
    setSubmitting(true);
    try {
      await connect({ deploymentUrl, adminKey });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="bg-canvas text-ink relative flex min-h-dvh flex-col items-center justify-center gap-6 p-6">
      <div className="absolute top-4 right-4">
        <LanguageToggle />
      </div>
      <div className="flex flex-col items-center gap-2">
        <ProductMark className="size-12 rounded-lg text-lg" />
        <h1 className="text-page-title">{t("login.title")}</h1>
        <p className="text-caption-md text-muted-foreground">{t("login.subtitle")}</p>
      </div>

      <form onSubmit={handleSubmit} className="w-full max-w-md">
        <SettingsCard
          title={t("login.cardTitle")}
          description={t("login.cardDescription")}
          footer={
            <div className="flex justify-end">
              <Button type="submit" disabled={!canSubmit || checking}>
                <LogIn />
                {checking ? t("login.connecting") : t("login.logIn")}
              </Button>
            </div>
          }
        >
          <div className="flex flex-col gap-3">
            <FormField
              label={t("login.deploymentUrl")}
              hint={t("login.deploymentUrlHint")}
            >
              <Input
                id="deployment-url"
                name="deploymentUrl"
                autoComplete="url"
                spellCheck={false}
                placeholder="http://localhost:8787/v1"
                value={deploymentUrl}
                onChange={(event) => setDeploymentUrl(event.target.value)}
              />
            </FormField>

            <FormField
              label={t("login.adminKey")}
              hint={
                <>
                  {t("login.adminKeyHintBefore")}{" "}
                  <code className="font-mono">VULTRO_ADMIN_TOKEN</code>
                  {t("login.adminKeyHintAfter")}
                </>
              }
            >
              <div className="relative">
                <Input
                  id="admin-key"
                  name="adminKey"
                  autoComplete="off"
                  spellCheck={false}
                  type={showKey ? "text" : "password"}
                  placeholder="VULTRO_ADMIN_TOKEN"
                  className="pr-9"
                  value={adminKey}
                  onChange={(event) => setAdminKey(event.target.value)}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={showKey ? t("login.hideKey") : t("login.showKey")}
                  className="absolute top-1/2 right-1 -translate-y-1/2"
                  onClick={() => setShowKey((value) => !value)}
                >
                  {showKey ? <EyeOff /> : <Eye />}
                </Button>
              </div>
            </FormField>

            {error ? (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}
          </div>
        </SettingsCard>
      </form>

      <p className="text-caption-md text-muted-foreground max-w-md text-center">
        {t("login.paramHintBefore")}{" "}
        <code className="font-mono">?deploymentUrl=…&amp;adminKey=…</code>{" "}
        {t("login.paramHintAfter")}
      </p>
    </div>
  );
}
