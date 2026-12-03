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
import { useDeployment } from "@/lib/deployment";

/**
 * 登录页。
 *
 * 官方自托管 dashboard 的入口是「Deployment URL + Admin Key」两个字段，
 * 这里保持同样的心智模型，但额外做了两件事：
 *
 * 1. URL 允许省略 `http://`，本地调试直接填 `localhost:8787/v1` 即可；
 * 2. 提交失败时保留用户输入，只显示错误提示，不清空表单。
 */
export function LoginPage() {
  const { connect, error, status } = useDeployment();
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
    <div className="flex min-h-dvh flex-col items-center justify-center gap-6 bg-background p-6">
      <div className="flex flex-col items-center gap-2">
        <div className="flex size-12 items-center justify-center rounded-xl bg-primary text-lg font-bold text-primary-foreground">
          V
        </div>
        <h1 className="text-xl font-semibold">Vultro Dashboard</h1>
        <p className="text-sm text-muted-foreground">Connect to a Vultro deployment</p>
      </div>

      <Card className="w-full max-w-md">
        <form onSubmit={handleSubmit}>
          <CardHeader>
            <CardTitle>Log in to deployment</CardTitle>
            <CardDescription>
              The admin key is required every time you open the dashboard.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <Label htmlFor="deployment-url">Deployment URL</Label>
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
                You can omit the protocol when it matches the dashboard origin. Include
                any path prefix.
              </p>
            </div>

            <div className="flex flex-col gap-2">
              <Label htmlFor="admin-key">Admin Key</Label>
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
                  aria-label={showKey ? "Hide admin key" : "Show admin key"}
                  className="absolute top-1/2 right-1 -translate-y-1/2"
                  onClick={() => setShowKey((value) => !value)}
                >
                  {showKey ? <EyeOff /> : <Eye />}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                Use the deployment's <code className="font-mono">VULTRO_ADMIN_TOKEN</code>
                . Local requests are trusted when no token is configured.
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
              {checking ? "Connecting…" : "Log In"}
            </Button>
          </CardFooter>
        </form>
      </Card>

      <p className="max-w-md text-center text-xs text-muted-foreground">
        You can also pass{" "}
        <code className="font-mono">?deploymentUrl=…&amp;adminKey=…</code> to log in
        automatically. The parameters are removed from the address bar after they are
        read.
      </p>
    </div>
  );
}
