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
import type { DashboardClient, HistoryEntry, SnapshotSummary } from "../lib/api";
import { errorMessage, formatBytes, formatDateTime, prettyJson } from "../lib/format";

interface HistoryPageProps {
  client: DashboardClient;
  readOnly: boolean;
  refreshToken: number;
  /** 快照恢复后通知外层刷新其它页面数据。 */
  onRestored?: () => void;
}

const PAGE_SIZE = 50;
const OP_OPTIONS = [
  { value: "", label: "全部操作" },
  { value: "insert", label: "insert" },
  { value: "update", label: "update" },
  { value: "delete", label: "delete" },
] as const;

const OP_VARIANT: Record<HistoryEntry["op"], "secondary" | "outline" | "destructive"> = {
  insert: "secondary",
  update: "outline",
  delete: "destructive",
};

/**
 * 「历史」页：文档级变更历史。
 *
 * 每次 mutation 提交时，DocumentStore 会在同一个 SQLite 事务里写入
 * `_vultro_history`（insert / update / delete + before/after 快照），
 * 因此回滚的 mutation 不会出现在这里。只保留最近 20000 条。
 *
 * 这不是 Convex Cloud 的「部署快照」；它是本地运行时的可观测性能力，
 * 方便排查数据变化和确认写入内容。
 */
export function HistoryPage({ client, readOnly, refreshToken, onRestored }: HistoryPageProps) {
  const [entries, setEntries] = useState<HistoryEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [tableInput, setTableInput] = useState("");
  const [table, setTable] = useState("");
  const [op, setOp] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const loadRequest = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++loadRequest.current;
    const isCurrent = () => requestId === loadRequest.current;
    setLoading(true);
    try {
      const response = await client.history({
        ...(table ? { table } : {}),
        ...(op ? { op } : {}),
        limit: PAGE_SIZE,
        offset,
      });
      if (!isCurrent()) return;
      setEntries(response.entries);
      setTotal(response.total);
      setError(null);
    } catch (loadError) {
      if (!isCurrent()) return;
      setError(errorMessage(loadError));
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [client, offset, op, table]);

  useEffect(() => {
    void load();
  }, [load, refreshToken]);

  const pageNumber = Math.floor(offset / PAGE_SIZE) + 1;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <>
    <SnapshotPanel
      client={client}
      readOnly={readOnly}
      refreshToken={refreshToken}
      onRestored={onRestored}
    />
    <Card size="sm">
      <CardHeader className="gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle>变更历史</CardTitle>
            <CardDescription>
              共 {total} 条文档变更 · 只保留最近 20000 条
            </CardDescription>
          </div>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            刷新
          </Button>
        </div>

        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            setOffset(0);
            setTable(tableInput.trim());
          }}
        >
          <Input
            value={tableInput}
            onChange={(event) => setTableInput(event.target.value)}
            placeholder="按表名筛选…"
            className="max-w-xs"
          />
          <select
            value={op}
            onChange={(event) => {
              setOffset(0);
              setOp(event.target.value);
            }}
            className="h-8 rounded-lg border border-input bg-transparent px-2 text-xs outline-none focus-visible:border-ring"
          >
            {OP_OPTIONS.map((option) => (
              <option key={option.value || "all"} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          <Button type="submit" variant="outline" size="sm">
            筛选
          </Button>
          {(table || op) && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setTable("");
                setTableInput("");
                setOp("");
                setOffset(0);
              }}
            >
              清除筛选
            </Button>
          )}
        </form>
      </CardHeader>

      <CardContent className="px-0">
        {error && (
          <div className="mx-3 mb-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {error}
          </div>
        )}

        <div className="max-w-full overflow-x-auto border-y border-border/60">
          <table className="w-full min-w-[860px] border-collapse text-left text-xs">
            <thead className="bg-muted/40 text-muted-foreground">
              <tr>
                <th className="w-44 px-3 py-2 font-medium">时间</th>
                <th className="w-24 px-3 py-2 font-medium">操作</th>
                <th className="w-32 px-3 py-2 font-medium">表</th>
                <th className="px-3 py-2 font-medium">文档</th>
                <th className="px-3 py-2 font-medium">变更内容</th>
              </tr>
            </thead>
            <tbody>
              {loading && entries.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-3 py-8 text-center text-muted-foreground">
                    加载中…
                  </td>
                </tr>
              ) : entries.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-3 py-8 text-center text-muted-foreground">
                    还没有变更记录
                  </td>
                </tr>
              ) : (
                entries.map((entry) => (
                  <tr key={entry.seq} className="border-t border-border/50 align-top">
                    <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">
                      {formatDateTime(entry.commitTs)}
                    </td>
                    <td className="px-3 py-2">
                      <Badge variant={OP_VARIANT[entry.op]}>{entry.op}</Badge>
                    </td>
                    <td className="px-3 py-2 font-mono">{entry.tableName}</td>
                    <td className="px-3 py-2 font-mono">{entry.docId}</td>
                    <td className="px-3 py-2">
                      <details>
                        <summary className="cursor-pointer text-muted-foreground">
                          before / after
                        </summary>
                        <div className="mt-2 grid gap-2 lg:grid-cols-2">
                          <div>
                            <p className="mb-1 text-[11px] text-muted-foreground">before</p>
                            <pre className="max-h-64 overflow-auto rounded border border-border/60 bg-muted/20 p-2 text-[11px]">
                              {prettyJson(entry.before)}
                            </pre>
                          </div>
                          <div>
                            <p className="mb-1 text-[11px] text-muted-foreground">after</p>
                            <pre className="max-h-64 overflow-auto rounded border border-border/60 bg-muted/20 p-2 text-[11px]">
                              {prettyJson(entry.after)}
                            </pre>
                          </div>
                        </div>
                      </details>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs text-muted-foreground">
          <span>
            第 {pageNumber} / {totalPages} 页
          </span>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="xs"
              onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
              disabled={offset === 0}
            >
              上一页
            </Button>
            <Button
              variant="outline"
              size="xs"
              onClick={() => setOffset(offset + PAGE_SIZE)}
              disabled={pageNumber >= totalPages}
            >
              下一页
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>
    </>
  );
}

/**
 * Deployment 快照面板。
 *
 * 快照包含 app / 所有 component 的表、文档原始 ID、创建时间和文件存储内容。
 * 恢复会走真实事务和 schema 校验；失败时文档事务回滚。
 */
function SnapshotPanel({
  client,
  readOnly,
  refreshToken,
  onRestored,
}: {
  client: DashboardClient;
  readOnly: boolean;
  refreshToken: number;
  onRestored?: () => void;
}) {
  const [snapshots, setSnapshots] = useState<SnapshotSummary[]>([]);
  const [label, setLabel] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const loadRequest = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++loadRequest.current;
    const isCurrent = () => requestId === loadRequest.current;
    setLoading(true);
    try {
      const list = await client.snapshots();
      if (!isCurrent()) return;
      setSnapshots(list);
      setError(null);
    } catch (loadError) {
      if (!isCurrent()) return;
      setError(errorMessage(loadError));
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load, refreshToken]);

  const create = async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const created = await client.createSnapshot(label.trim());
      setLabel("");
      setMessage(`已创建快照：${created.snapshot.label || created.snapshot.id.slice(0, 8)}`);
      await load();
    } catch (createError) {
      setError(errorMessage(createError));
    } finally {
      setBusy(false);
    }
  };

  const restore = async (snapshot: SnapshotSummary) => {
    if (
      !window.confirm(
        `恢复快照「${snapshot.label || snapshot.id}」？当前数据会被替换，恢复会走真实事务和 schema 校验。`,
      )
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await client.restoreSnapshot(snapshot.id);
      setMessage(
        `已恢复 ${result.result.documents} 条文档、${result.result.files} 个文件（v${result.result.version}）`,
      );
      onRestored?.();
      await load();
    } catch (restoreError) {
      setError(errorMessage(restoreError));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (snapshot: SnapshotSummary) => {
    if (!window.confirm(`删除快照「${snapshot.label || snapshot.id}」？`)) return;
    setBusy(true);
    try {
      await client.deleteSnapshot(snapshot.id);
      await load();
    } catch (removeError) {
      setError(errorMessage(removeError));
    } finally {
      setBusy(false);
    }
  };

  const importFile = async (file: File) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const text = await file.text();
      const snapshot = JSON.parse(text) as unknown;
      if (!window.confirm("上传快照会替换当前 deployment 数据，继续？")) return;
      const result = await client.importSnapshot(snapshot);
      setMessage(
        `已导入 ${result.result.documents} 条文档、${result.result.files} 个文件`,
      );
      onRestored?.();
      await load();
    } catch (importError) {
      setError(errorMessage(importError));
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  return (
    <Card size="sm" className="mb-4">
      <CardHeader className="gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle>部署快照</CardTitle>
            <CardDescription>
              导出 / 恢复 app、components 和文件存储 · 保留最近 20 个
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              placeholder="快照标签（可选）"
              className="w-44"
            />
            <Button
              size="sm"
              onClick={() => void create()}
              disabled={readOnly || busy}
              title={readOnly ? "Dashboard 处于只读模式" : undefined}
            >
              创建快照
            </Button>
            <input
              ref={fileRef}
              type="file"
              accept="application/json,.json"
              hidden
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void importFile(file);
              }}
            />
            <Button
              variant="outline"
              size="sm"
              onClick={() => fileRef.current?.click()}
              disabled={readOnly || busy}
            >
              导入快照
            </Button>
          </div>
        </div>
        {error && <p className="text-xs text-destructive">{error}</p>}
        {message && <p className="text-xs text-muted-foreground">{message}</p>}
      </CardHeader>
      <CardContent className="px-0">
        <div className="max-w-full overflow-x-auto border-y border-border/60">
          <table className="w-full min-w-[760px] border-collapse text-left text-xs">
            <thead className="bg-muted/40 text-muted-foreground">
              <tr>
                <th className="w-44 px-3 py-2 font-medium">创建时间</th>
                <th className="px-3 py-2 font-medium">标签</th>
                <th className="w-24 px-3 py-2 font-medium">文档</th>
                <th className="w-24 px-3 py-2 font-medium">文件</th>
                <th className="w-24 px-3 py-2 font-medium">大小</th>
                <th className="w-40 px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td colSpan={6} className="px-3 py-8 text-center text-muted-foreground">
                    加载中…
                  </td>
                </tr>
              ) : snapshots.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-3 py-8 text-center text-muted-foreground">
                    还没有快照，先创建一个备份
                  </td>
                </tr>
              ) : (
                snapshots.map((snapshot) => (
                  <tr key={snapshot.id} className="border-t border-border/50">
                    <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">
                      {formatDateTime(snapshot.createdAt)}
                    </td>
                    <td className="px-3 py-2">{snapshot.label || "—"}</td>
                    <td className="px-3 py-2 text-muted-foreground">
                      {snapshot.documentCount}
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">{snapshot.fileCount}</td>
                    <td className="px-3 py-2 text-muted-foreground">
                      {formatBytes(snapshot.size)}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-right">
                      <a
                        href={client.snapshotUrl(snapshot.id)}
                        target="_blank"
                        rel="noreferrer"
                        className="px-1.5 text-xs text-primary underline-offset-4 hover:underline"
                      >
                        下载
                      </a>
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => void restore(snapshot)}
                        disabled={readOnly || busy}
                      >
                        恢复
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => void remove(snapshot)}
                        disabled={readOnly || busy}
                      >
                        删除
                      </Button>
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
