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
        <p className="text-sm text-muted-foreground">连接一个 Vultro / Convex 兼容部署</p>
      </div>

      <Card className="w-full max-w-md">
        <form onSubmit={handleSubmit}>
          <CardHeader>
            <CardTitle>登录部署</CardTitle>
            <CardDescription>
              Admin key 只保存在当前标签页的 sessionStorage，关闭页面即失效。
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
                与前端同源时可省略协议；带路径前缀时把前缀一起填进来。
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
                  aria-label={showKey ? "隐藏 admin key" : "显示 admin key"}
                  className="absolute top-1/2 right-1 -translate-y-1/2"
                  onClick={() => setShowKey((value) => !value)}
                >
                  {showKey ? <EyeOff /> : <Eye />}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                对应部署的 <code className="font-mono">VULTRO_ADMIN_TOKEN</code>
                ；本地开发在未配置 token 时由 localhost 放行。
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
              {checking ? "连接中…" : "登录"}
            </Button>
          </CardFooter>
        </form>
      </Card>

      <p className="max-w-md text-center text-xs text-muted-foreground">
        也可以在 URL 里传{" "}
        <code className="font-mono">?deploymentUrl=…&amp;adminKey=…</code>{" "}
        自动登录；参数读取后会立即从地址栏移除。
      </p>
    </div>
  );
}
