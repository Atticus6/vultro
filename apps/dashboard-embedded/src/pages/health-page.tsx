import { useCallback, useEffect, useState } from "react";
import { Badge } from "@vultro/ui/components/badge";
import { Button } from "@vultro/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@vultro/ui/components/card";
import {
  type AnalyticsResponse,
  type BackendStatus,
  type DashboardClient,
  type SchemaResponse,
  type UsageResponse,
} from "../lib/api";
import { errorMessage } from "../lib/format";

interface HealthPageProps {
  client: DashboardClient;
  readOnly: boolean;
  refreshToken: number;
}

/**
 * 「概览」页：deployment 的健康信息。
 *
 * 数据来自 `/analytics` 与 `/schema`：文档数、函数数、日志数、版本号，
 * 以及每张表的校验器和索引，方便确认 schema 是否按预期加载。
 */
export function HealthPage({ client, readOnly, refreshToken }: HealthPageProps) {
  const [analytics, setAnalytics] = useState<AnalyticsResponse | null>(null);
  const [schema, setSchema] = useState<SchemaResponse | null>(null);
  const [usage, setUsage] = useState<UsageResponse | null>(null);
  const [backends, setBackends] = useState<BackendStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [analyticsResponse, schemaResponse, usageResponse, backendResponse] =
        await Promise.all([
          client.analytics(),
          client.schema(),
          client.usage(),
          client.backends(),
        ]);
      setAnalytics(analyticsResponse);
      setSchema(schemaResponse);
      setUsage(usageResponse);
      setBackends(backendResponse);
      setError(null);
    } catch (loadError) {
      setError(errorMessage(loadError));
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load, refreshToken]);

  return (
    <div className="space-y-4">
      {error && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard label="文档总数" value={analytics?.totalDocuments} loading={loading} />
        <StatCard label="数据表" value={analytics?.tables.length} loading={loading} />
        <StatCard label="函数" value={analytics?.totalFunctions} loading={loading} />
        <StatCard label="执行日志" value={analytics?.logCount} loading={loading} />
        <StatCard label="文件" value={analytics?.storageFiles} loading={loading} />
        <StatCard label="计划任务" value={analytics?.scheduledJobs} loading={loading} />
        <StatCard label="变更历史" value={analytics?.historyEntries} loading={loading} />
        <StatCard label="函数调用" value={usage?.totals.invocations} loading={loading} />
        <StatCard label="调用错误" value={usage?.totals.errors} loading={loading} />
        <StatCard label="日志行" value={usage?.totals.logLines} loading={loading} />
      </div>

      <Card size="sm">
        <CardHeader className="flex flex-row items-center justify-between gap-2">
          <div>
            <CardTitle>Deployment</CardTitle>
            <CardDescription>当前连接的 deployment 基本信息</CardDescription>
          </div>
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            刷新
          </Button>
        </CardHeader>
        <CardContent className="grid gap-3 text-sm sm:grid-cols-2">
          <InfoRow label="地址" value={client.deploymentUrl} mono />
          <InfoRow label="版本号" value={analytics?.version ?? schema?.version} />
          <InfoRow label="只读模式" value={readOnly ? "是" : "否"} />
          <InfoRow label="Schema 表数量" value={schema?.tables.length} />
          <InfoRow label="SQL 后端" value={backends?.sql.kind ?? "-"} mono />
          <InfoRow label="R2 文件内容" value={backends?.r2.configured ? "已启用" : "未配置"} />
          <InfoRow
            label="D1 持久化"
            value={
              backends?.d1.configured
                ? `v${backends.d1.summary?.version ?? "-"} · ${backends.d1.summary?.size ?? 0}B`
                : "未配置"
            }
          />
        </CardContent>
      </Card>

      <Card size="sm">
        <CardHeader>
          <CardTitle>函数调用 usage</CardTitle>
          <CardDescription>
            最近 {usage?.totals.invocations ?? 0} 次调用 · 平均耗时{" "}
            {usage?.totals.averageDurationMs ?? 0}ms · 读写文档{" "}
            {usage?.totals.databaseReadDocuments ?? 0}/
            {usage?.totals.databaseWriteDocuments ?? 0}
          </CardDescription>
        </CardHeader>
        <CardContent className="px-0">
          {!usage || usage.functions.length === 0 ? (
            <p className="px-3 pb-3 text-xs text-muted-foreground">
              调用函数后这里会显示次数、错误与耗时汇总。
            </p>
          ) : (
            <div className="max-w-full overflow-x-auto border-y border-border/60">
              <table className="w-full min-w-[560px] border-collapse text-left text-xs">
                <thead className="bg-muted/40 text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 font-medium">函数</th>
                    <th className="w-20 px-3 py-2 font-medium">调用</th>
                    <th className="w-20 px-3 py-2 font-medium">错误</th>
                    <th className="w-24 px-3 py-2 font-medium">平均耗时</th>
                    <th className="w-20 px-3 py-2 font-medium">日志</th>
                  </tr>
                </thead>
                <tbody>
                  {usage.functions.map((entry) => (
                    <tr
                      key={`${entry.component ?? "app"}:${entry.path}`}
                      className="border-t border-border/50"
                    >
                      <td className="px-3 py-2 font-mono">
                        {entry.component ? `${entry.component}:` : ""}
                        {entry.path}
                      </td>
                      <td className="px-3 py-2 tabular-nums">{entry.invocations}</td>
                      <td className="px-3 py-2 tabular-nums">{entry.errors}</td>
                      <td className="px-3 py-2 tabular-nums">{entry.averageDurationMs}ms</td>
                      <td className="px-3 py-2 tabular-nums">{entry.logLines}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      <Card size="sm">
        <CardHeader>
          <CardTitle>Schema</CardTitle>
          <CardDescription>表、字段校验器与索引</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {loading && !schema ? (
            <p className="text-xs text-muted-foreground">加载中…</p>
          ) : (schema?.tables.length ?? 0) === 0 ? (
            <p className="text-xs text-muted-foreground">schema 里还没有表</p>
          ) : (
            schema?.tables.map((table) => (
              <div
                key={table.name}
                className="rounded-lg border border-border/60 bg-muted/20 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-sm">{table.name}</span>
                  <Badge variant="secondary">表号 {table.number}</Badge>
                </div>
                <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-all font-mono text-xs text-muted-foreground">
                  {table.validator}
                </pre>
                {table.indexes.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-2">
                    {table.indexes.map((index) => (
                      <Badge key={index.name} variant="outline" className="font-mono">
                        {index.name}({index.fields.join(", ")})
                        {index.virtual ? " · virtual" : ""}
                      </Badge>
                    ))}
                  </div>
                )}
              </div>
            ))
          )}
        </CardContent>
      </Card>
    </div>
  );
}

/** 顶部统计卡片：数值加载中显示占位符，避免闪烁成 0。 */
function StatCard({
  label,
  value,
  loading,
}: {
  label: string;
  value: number | undefined;
  loading: boolean;
}) {
  return (
    <Card size="sm">
      <CardHeader>
        <CardDescription>{label}</CardDescription>
        <CardTitle className="text-2xl tabular-nums">
          {loading && value === undefined ? "…" : (value ?? 0)}
        </CardTitle>
      </CardHeader>
    </Card>
  );
}

function InfoRow({
  label,
  value,
  mono,
}: {
  label: string;
  value: string | number | undefined;
  mono?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border border-border/50 px-3 py-2">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className={`truncate text-sm ${mono ? "font-mono" : ""}`}>{value ?? "-"}</span>
    </div>
  );
}
