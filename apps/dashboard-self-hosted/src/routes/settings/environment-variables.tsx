import { createFileRoute } from "@tanstack/react-router";
import { KeyRound } from "lucide-react";
import { Alert, AlertDescription } from "@vultro/ui/components/alert";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@vultro/ui/components/table";
import { EmptyState } from "@/components/app-shell";
import { useSystemQuery } from "@/lib/deployment";
import { stringifyJson } from "@/lib/format";

/**
 * Settings → Environment Variables。
 *
 * Vultro 的环境变量由平台在运行时注入（wrangler `vars` / `.dev.vars` /
 * 宿主进程环境），不会像 Convex Cloud 那样存在 deployment 数据库里。
 * 系统 UDF 返回空数组时，这里明确提示去哪里配置，而不是显示一个
 * 让人误以为「变量丢了」的空表。
 */
export const Route = createFileRoute("/settings/environment-variables")({
  component: EnvironmentVariables,
});

function EnvironmentVariables() {
  const variables = useSystemQuery<unknown[]>(
    "_system/frontend/listEnvironmentVariables:default",
  );

  return (
    <div className="flex flex-col gap-4">
      <Alert>
        <KeyRound className="size-4" />
        <AlertDescription>
          环境变量由部署平台注入：Cloudflare 用 <code>wrangler.jsonc</code> 的{" "}
          <code>vars</code> / <code>.dev.vars</code>，Bun / Node 用宿主进程环境。
          敏感值请用 <code>wrangler secret put</code> 或平台 secret，不要写进 dashboard。
        </AlertDescription>
      </Alert>

      {variables && variables.length > 0 ? (
        <div className="overflow-hidden rounded-xl border border-border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Value</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {variables.map((variable, index) => (
                <TableRow key={index}>
                  <TableCell className="font-mono text-xs">
                    {String(
                      (variable as { name?: unknown })?.name ?? `variable_${index}`,
                    )}
                  </TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">
                    {stringifyJson(variable)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : (
        <EmptyState
          icon={KeyRound}
          title="没有 dashboard 可管理的环境变量"
          description="这是预期行为：Vultro 的变量在部署配置里，而不是 deployment 数据库中。"
        />
      )}
    </div>
  );
}
