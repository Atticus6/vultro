import { useMemo, useState, type FormEvent } from "react";
import { Eye, EyeOff, LogIn } from "lucide-react";
import { Alert, AlertDescription } from "@vultro/ui/components/alert";
import { Button } from "@vultro/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@vultro/ui/components/card";
import { Input } from "@vultro/ui/components/input";
import { Label } from "@vultro/ui/components/label";
import { LanguageToggle } from "@/components/language-toggle";
import { useDeployment } from "@/lib/deployment";
import { useI18n } from "@/lib/i18n";

/**
 * Login page.
 *
 * The official self-hosted dashboard asks for "Deployment URL + Admin Key"; this page keeps
 * the same mental model and adds two things:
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
  const canSubmit = useMemo(
    () => deploymentUrl.trim().length > 0 && adminKey.trim().length > 0,
    [deploymentUrl, adminKey],
  );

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
    <div className="relative flex min-h-dvh flex-col items-center justify-center gap-6 bg-background p-6">
      <div className="absolute top-4 right-4">
        <LanguageToggle />
      </div>
      <div className="flex flex-col items-center gap-2">
        <div className="flex size-12 items-center justify-center rounded-lg bg-ink text-lg font-medium text-primary-foreground">
          V
        </div>
        <h1 className="text-base font-bold">{t("login.title")}</h1>
        <p className="text-sm text-muted-foreground">{t("login.subtitle")}</p>
      </div>

      <Card className="w-full max-w-md">
        <form onSubmit={handleSubmit}>
          <CardHeader>
            <CardTitle>{t("login.cardTitle")}</CardTitle>
            <CardDescription>{t("login.cardDescription")}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <Label htmlFor="deployment-url">{t("login.deploymentUrl")}</Label>
              <Input
                id="deployment-url"
                name="deploymentUrl"
                autoComplete="url"
                spellCheck={false}
                placeholder="http://localhost:8787/v1"
                value={deploymentUrl}
                onChange={(event) => setDeploymentUrl(event.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                {t("login.deploymentUrlHint")}
              </p>
            </div>

            <div className="flex flex-col gap-2">
              <Label htmlFor="admin-key">{t("login.adminKey")}</Label>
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
              <p className="text-xs text-muted-foreground">
                {t("login.adminKeyHintBefore")}{" "}
                <code className="font-mono">VULTRO_ADMIN_TOKEN</code>
                {t("login.adminKeyHintAfter")}
              </p>
            </div>

            {error ? (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}
          </CardContent>
          <CardFooter className="justify-end">
            <Button type="submit" disabled={!canSubmit || checking}>
              <LogIn />
              {checking ? t("login.connecting") : t("login.logIn")}
            </Button>
          </CardFooter>
        </form>
      </Card>

      <p className="max-w-md text-center text-xs text-muted-foreground">
        {t("login.paramHintBefore")}{" "}
        <code className="font-mono">?deploymentUrl=…&amp;adminKey=…</code>{" "}
        {t("login.paramHintAfter")}
      </p>
    </div>
  );
}
