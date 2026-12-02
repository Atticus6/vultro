import { useCallback, useEffect, useRef, useState } from "react";
import { Badge } from "@vultro/ui/components/badge";
import { Button } from "@vultro/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@vultro/ui/components/card";
import { Input } from "@vultro/ui/components/input";
import type { DashboardClient, ExecutionLogEntry } from "../lib/api";
import { errorMessage, formatDuration, formatTimestamp } from "../lib/format";

interface LogsPageProps {
  client: DashboardClient;
  readOnly: boolean;
  refreshToken: number;
}

const KIND_OPTIONS = ["", "query", "mutation", "action", "dashboard"] as const;
const STATUS_OPTIONS = ["", "success", "error"] as const;

/**
 * 「日志」页：读取 runtime 的执行日志并支持筛选 / 清空。
 *
 * 日志只保存在 Durable Object 内存中（最近 500 条），是开发期可观测性工具，
 * 不是持久化的审计日志；因此刷新后仍然只有当前实例产生的记录。
 */
export function LogsPage({ client, readOnly, refreshToken }: LogsPageProps) {
  const [logs, setLogs] = useState<ExecutionLogEntry[]>([]);
  const [kind, setKind] = useState("");
  const [status, setStatus] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const loadRequest = useRef(0);

  const loadLogs = useCallback(async () => {
    const requestId = ++loadRequest.current;
    const isCurrent = () => requestId === loadRequest.current;
    setLoading(true);
    try {
      const response = await client.logs({
        kind: kind || undefined,
        status: status || undefined,
        search: search || undefined,
      });
      if (!isCurrent()) return;
      setLogs(response.logs);
      setError(null);
    } catch (loadError) {
      if (!isCurrent()) return;
      setError(errorMessage(loadError));
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [client, kind, search, status]);

  useEffect(() => {
    void loadLogs();
  }, [loadLogs, refreshToken]);

  const clearLogs = async () => {
    if (!window.confirm("清空 dashboard 的执行日志？")) return;
    try {
      await client.clearLogs();
      await loadLogs();
    } catch (clearError) {
      setError(errorMessage(clearError));
    }
  };

  return (
    <Card size="sm">
      <CardHeader className="gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle>执行日志</CardTitle>
            <CardDescription>最近 {logs.length} 条（最多 500 条）</CardDescription>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => void loadLogs()}>
              刷新
            </Button>
            <Button
              variant="destructive"
              size="sm"
              onClick={() => void clearLogs()}
              disabled={readOnly || logs.length === 0}
              title={readOnly ? "Dashboard 处于只读模式" : undefined}
            >
              清空日志
            </Button>
          </div>
        </div>

        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            setSearch(searchInput.trim());
          }}
        >
          <select
            value={kind}
            onChange={(event) => setKind(event.target.value)}
            className="h-8 rounded-lg border border-input bg-transparent px-2 text-xs outline-none focus-visible:border-ring"
          >
            {KIND_OPTIONS.map((option) => (
              <option key={option || "all"} value={option}>
                {option || "全部类型"}
              </option>
            ))}
          </select>
          <select
            value={status}
            onChange={(event) => setStatus(event.target.value)}
            className="h-8 rounded-lg border border-input bg-transparent px-2 text-xs outline-none focus-visible:border-ring"
          >
            {STATUS_OPTIONS.map((option) => (
              <option key={option || "all"} value={option}>
                {option || "全部状态"}
              </option>
            ))}
          </select>
          <Input
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
            placeholder="按路径 / 错误搜索…"
            className="max-w-xs"
          />
          <Button type="submit" variant="outline" size="sm">
            搜索
          </Button>
        </form>
      </CardHeader>

      <CardContent className="px-0">
        {error && (
          <div className="mx-3 mb-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {error}
          </div>
        )}

        <div className="max-w-full overflow-x-auto border-y border-border/60">
          <table className="w-full min-w-[720px] border-collapse text-left text-xs">
            <thead className="bg-muted/40 text-muted-foreground">
              <tr>
                <th className="w-20 px-3 py-2 font-medium">时间</th>
                <th className="w-24 px-3 py-2 font-medium">类型</th>
                <th className="px-3 py-2 font-medium">路径</th>
                <th className="w-20 px-3 py-2 font-medium">状态</th>
                <th className="w-20 px-3 py-2 font-medium">耗时</th>
                <th className="w-24 px-3 py-2 font-medium">版本</th>
              </tr>
            </thead>
            <tbody>
              {loading && logs.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-3 py-8 text-center text-muted-foreground">
                    加载中…
                  </td>
                </tr>
              ) : logs.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-3 py-8 text-center text-muted-foreground">
                    没有符合条件的日志
                  </td>
                </tr>
              ) : (
                logs.map((entry) => (
                  <tr key={entry.id} className="border-t border-border/50 align-top">
                    <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">
                      {formatTimestamp(entry.at)}
                    </td>
                    <td className="px-3 py-2">
                      <Badge variant="outline">{entry.kind}</Badge>
                    </td>
                    <td className="px-3 py-2">
                      <span className="font-mono">{entry.path}</span>
                      {entry.logLines?.map((line, index) => (
                        <p
                          key={`${entry.id}-log-${index}`}
                          className="mt-1 max-w-[520px] whitespace-pre-wrap break-words font-mono text-[11px] text-muted-foreground"
                        >
                          <span
                            className={
                              line.level === "ERROR" || line.level === "WARN"
                                ? "text-destructive"
                                : "text-foreground/70"
                            }
                          >
                            [{line.level}]
                          </span>{" "}
                          {line.messages.join(" ")}
                        </p>
                      ))}
                      {entry.error && (
                        <p className="mt-1 max-w-[420px] truncate text-destructive" title={entry.error}>
                          {entry.error}
                        </p>
                      )}
                    </td>
                    <td className="px-3 py-2">
                      <Badge variant={entry.status === "success" ? "secondary" : "destructive"}>
                        {entry.status}
                      </Badge>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">
                      {formatDuration(entry.durationMs)}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">
                      {entry.version ?? "-"}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </CardContent>
    </Card>
  );
}
