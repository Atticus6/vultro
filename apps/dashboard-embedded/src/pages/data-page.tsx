import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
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
import { Separator } from "@vultro/ui/components/separator";
import { cn } from "@vultro/ui/lib/utils";
import { FieldLabel, JsonEditor } from "../components/json-editor";
import {
  isRecord,
  type DashboardClient,
  type DocumentsResponse,
  type TableInfo,
} from "../lib/api";
import { errorMessage, formatCellValue, prettyJson } from "../lib/format";

interface DataPageProps {
  client: DashboardClient;
  readOnly: boolean;
  /** 顶层「刷新」按钮递增该值，页面据此重新拉取数据。 */
  refreshToken: number;
}

type EditorState =
  | { mode: "insert"; table: string }
  | { mode: "edit"; table: string; id: string };

const PAGE_SIZE = 50;

/**
 * 「数据」页：表列表 + 文档浏览 + 增删改。
 *
 * 所有写操作都调用 `/_dashboard/api/tables/*`，因此和 mutation 一样走真实事务、
 * schema 校验，并通过 Durable Object 通知实时订阅者；这里不做任何本地乐观写入，
 * 保证 dashboard 里看到的就是数据库真实状态。
 */
export function DataPage({ client, readOnly, refreshToken }: DataPageProps) {
  const [tables, setTables] = useState<TableInfo[]>([]);
  const [totalTables, setTotalTables] = useState(0);
  const [selectedTable, setSelectedTable] = useState<string | null>(null);
  const [documentList, setDocumentList] = useState<DocumentsResponse | null>(null);
  const [offset, setOffset] = useState(0);
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [loadingTables, setLoadingTables] = useState(true);
  const [loadingDocuments, setLoadingDocuments] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [documentError, setDocumentError] = useState<string | null>(null);
  const selectedTableRef = useRef<string | null>(selectedTable);
  const documentsRequest = useRef(0);
  const editorSession = useRef(0);

  const [editor, setEditor] = useState<EditorState | null>(null);
  const [editorValue, setEditorValue] = useState("");
  const [editorError, setEditorError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const loadTables = useCallback(async () => {
    setLoadingTables(true);
    try {
      const response = await client.tables();
      setTables(response.tables);
      setTotalTables(response.totalTables);
      setSelectedTable((current) => current ?? response.tables[0]?.name ?? null);
      setError(null);
    } catch (loadError) {
      setError(errorMessage(loadError));
    } finally {
      setLoadingTables(false);
    }
  }, [client]);

  const loadDocuments = useCallback(
    async (table: string) => {
      const requestId = ++documentsRequest.current;
      const isCurrent = () =>
        requestId === documentsRequest.current &&
        table === selectedTableRef.current;
      setLoadingDocuments(true);
      try {
        const response = await client.documents(table, {
          limit: PAGE_SIZE,
          offset,
          search: search || undefined,
        });
        if (!isCurrent()) return null;
        setDocumentList(response);
        setDocumentError(null);
        return response;
      } catch (loadError) {
        if (!isCurrent()) return null;
        setDocumentList(null);
        setDocumentError(errorMessage(loadError));
        return null;
      } finally {
        if (isCurrent()) setLoadingDocuments(false);
      }
    },
    [client, offset, search],
  );

  useEffect(() => {
    void loadTables();
  }, [loadTables, refreshToken]);

  useEffect(() => {
    selectedTableRef.current = selectedTable;
    if (!selectedTable) {
      setDocumentList(null);
      return;
    }
    void loadDocuments(selectedTable);
  }, [selectedTable, loadDocuments, refreshToken]);

  const columns = useMemo(() => {
    const keys = new Set<string>(["_id"]);
    for (const document of documentList?.documents ?? []) {
      for (const key of Object.keys(document)) keys.add(key);
    }
    return [...keys];
  }, [documentList]);

  const selectedTableInfo = tables.find((table) => table.name === selectedTable) ?? null;
  const total = documentList?.total ?? selectedTableInfo?.count ?? 0;
  const pageNumber = Math.floor(offset / PAGE_SIZE) + 1;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  /** 切换表时同时重置分页、搜索和编辑器，避免把上一张表的状态带过去。 */
  const selectTable = (table: string) => {
    editorSession.current += 1;
    setSaving(false);
    setSelectedTable(table);
    setOffset(0);
    setSearch("");
    setSearchInput("");
    setEditor(null);
    setEditorError(null);
  };

  const openInsert = () => {
    if (!selectedTable) return;
    editorSession.current += 1;
    setSaving(false);
    setEditor({ mode: "insert", table: selectedTable });
    setEditorValue("{\n  \n}");
    setEditorError(null);
  };

  const openEdit = (document: Record<string, unknown>) => {
    if (!selectedTable) return;
    const id = typeof document._id === "string" ? document._id : "";
    if (!id) return;
    // `_id` 与 `_creationTime` 由数据库维护，编辑时不应提交回去。
    const { _id: _ignoredId, _creationTime: _ignoredCreatedAt, ...rest } = document;
    editorSession.current += 1;
    setSaving(false);
    setEditor({ mode: "edit", table: selectedTable, id });
    setEditorValue(prettyJson(rest));
    setEditorError(null);
  };

  const save = async () => {
    if (!editor) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(editorValue);
    } catch (parseError) {
      setEditorError(`JSON 解析失败：${errorMessage(parseError)}`);
      return;
    }
    if (!isRecord(parsed)) {
      setEditorError("文档必须是一个 JSON 对象");
      return;
    }

    const sessionId = editorSession.current;
    const isCurrent = () => sessionId === editorSession.current;
    setSaving(true);
    setEditorError(null);
    try {
      if (editor.mode === "insert") {
        await client.insertDocument(editor.table, parsed);
      } else {
        await client.patchDocument(editor.table, editor.id, parsed);
      }
      if (!isCurrent()) return;
      setEditor(null);
      await loadTables();
      await loadDocuments(editor.table);
    } catch (saveError) {
      if (!isCurrent()) return;
      setEditorError(errorMessage(saveError));
    } finally {
      if (isCurrent()) setSaving(false);
    }
  };

  const remove = async (table: string, id: string) => {
    if (!window.confirm(`删除文档 ${id}？`)) return;
    try {
      await client.deleteDocument(table, id);
      await loadTables();
      const response = await loadDocuments(table);
      if (response && response.total <= offset && offset > 0) {
        setOffset(Math.max(0, offset - PAGE_SIZE));
      }
    } catch (removeError) {
      setError(errorMessage(removeError));
    }
  };

  const clear = async (table: string) => {
    if (!window.confirm(`清空表 "${table}" 的所有文档？此操作不可撤销。`)) return;
    try {
      await client.clearTable(table);
      setOffset(0);
      await loadTables();
      await loadDocuments(table);
    } catch (clearError) {
      setError(errorMessage(clearError));
    }
  };

  const submitSearch = (event: FormEvent) => {
    event.preventDefault();
    setOffset(0);
    setSearch(searchInput.trim());
  };

  return (
    <div className="grid gap-4 lg:grid-cols-[240px_minmax(0,1fr)]">
      <Card size="sm" className="h-fit">
        <CardHeader>
          <CardTitle>数据表</CardTitle>
          <CardDescription>{totalTables} 张表</CardDescription>
        </CardHeader>
        <CardContent className="space-y-1 p-2 pt-0">
          {loadingTables && tables.length === 0 ? (
            <p className="px-2 py-3 text-xs text-muted-foreground">加载中…</p>
          ) : tables.length === 0 ? (
            <p className="px-2 py-3 text-xs text-muted-foreground">schema 里还没有表</p>
          ) : (
            tables.map((table) => (
              <button
                key={table.name}
                type="button"
                onClick={() => selectTable(table.name)}
                className={cn(
                  "flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition-colors",
                  table.name === selectedTable
                    ? "bg-muted text-foreground"
                    : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                )}
              >
                <span className="truncate font-mono text-xs">{table.name}</span>
                <Badge variant="secondary">{table.count}</Badge>
              </button>
            ))
          )}
        </CardContent>
      </Card>

      <div className="min-w-0 space-y-4">
        {(error ?? documentError) && (
          <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {error ?? documentError}
          </div>
        )}

        {editor && (
          <Card size="sm">
            <CardHeader className="flex flex-row items-center justify-between gap-2">
              <div>
                <CardTitle>
                  {editor.mode === "insert" ? "新增文档" : "编辑文档"}
                </CardTitle>
                <CardDescription className="font-mono text-xs">
                  {editor.table}
                  {editor.mode === "edit" ? ` · ${editor.id}` : ""}
                </CardDescription>
              </div>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  editorSession.current += 1;
                  setSaving(false);
                  setEditor(null);
                  setEditorError(null);
                }}
              >
                关闭
              </Button>
            </CardHeader>
            <CardContent className="space-y-2">
              <JsonEditor
                value={editorValue}
                onChange={setEditorValue}
                rows={10}
                placeholder='{ "text": "hello" }'
              />
              {editorError && <p className="text-xs text-destructive">{editorError}</p>}
              <div className="flex items-center gap-2">
                <Button onClick={save} disabled={saving}>
                  {saving ? "保存中…" : "保存"}
                </Button>
                <Button
                  variant="ghost"
                  onClick={() => {
                    editorSession.current += 1;
                    setSaving(false);
                    setEditor(null);
                    setEditorError(null);
                  }}
                >
                  取消
                </Button>
                <span className="text-xs text-muted-foreground">
                  {editor.mode === "edit"
                    ? "提交内容会作为 patch，只覆盖出现的字段。"
                    : "文档会经过 schema 校验后写入。"}
                </span>
              </div>
            </CardContent>
          </Card>
        )}

        <Card size="sm" className="min-w-0">
          <CardHeader className="gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle className="font-mono text-sm">
                  {selectedTable ?? "未选择表"}
                </CardTitle>
                <CardDescription>
                  {total} 条文档
                  {selectedTableInfo ? ` · ${selectedTableInfo.indexes.length} 个索引` : ""}
                </CardDescription>
              </div>
              <div className="flex items-center gap-2">
                <Button variant="outline" size="sm" onClick={() => void loadTables()}>
                  刷新表
                </Button>
                <Button
                  size="sm"
                  onClick={openInsert}
                  disabled={!selectedTable || readOnly}
                  title={readOnly ? "Dashboard 处于只读模式" : undefined}
                >
                  新增
                </Button>
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={() => selectedTable && void clear(selectedTable)}
                  disabled={!selectedTable || readOnly || total === 0}
                >
                  清空
                </Button>
              </div>
            </div>

            <Separator />

            <form onSubmit={submitSearch} className="flex items-center gap-2">
              <Input
                value={searchInput}
                onChange={(event) => setSearchInput(event.target.value)}
                placeholder="搜索字段值…"
                className="max-w-xs"
              />
              <Button type="submit" variant="outline" size="sm">
                搜索
              </Button>
              {search && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setSearch("");
                    setSearchInput("");
                    setOffset(0);
                  }}
                >
                  清除搜索
                </Button>
              )}
            </form>
          </CardHeader>

          <CardContent className="min-w-0 px-0">
            <div className="max-w-full overflow-x-auto border-y border-border/60">
              <table className="w-full min-w-[640px] border-collapse text-left text-xs">
                <thead className="bg-muted/40 text-muted-foreground">
                  <tr>
                    {columns.map((column) => (
                      <th key={column} className="whitespace-nowrap px-3 py-2 font-medium">
                        {column}
                      </th>
                    ))}
                    <th className="w-24 px-3 py-2" />
                  </tr>
                </thead>
                <tbody>
                  {loadingDocuments ? (
                    <tr>
                      <td
                        colSpan={columns.length + 1}
                        className="px-3 py-8 text-center text-muted-foreground"
                      >
                        加载中…
                      </td>
                    </tr>
                  ) : (documentList?.documents.length ?? 0) === 0 ? (
                    <tr>
                      <td
                        colSpan={columns.length + 1}
                        className="px-3 py-8 text-center text-muted-foreground"
                      >
                        没有文档
                      </td>
                    </tr>
                  ) : (
                    documentList?.documents.map((document, index) => (
                      <tr
                        key={typeof document._id === "string" ? document._id : index}
                        className="border-t border-border/50 align-top hover:bg-muted/30"
                      >
                        {columns.map((column) => (
                          <td
                            key={column}
                            className="max-w-[320px] truncate px-3 py-2 font-mono"
                            title={formatCellValue(document[column])}
                          >
                            {column === "_id" ? (
                              <span className="text-muted-foreground">
                                {formatCellValue(document[column])}
                              </span>
                            ) : (
                              formatCellValue(document[column])
                            )}
                          </td>
                        ))}
                        <td className="whitespace-nowrap px-3 py-2 text-right">
                          <Button
                            variant="ghost"
                            size="xs"
                            onClick={() => openEdit(document)}
                            disabled={readOnly}
                          >
                            编辑
                          </Button>
                          <Button
                            variant="ghost"
                            size="xs"
                            onClick={() =>
                              typeof document._id === "string" &&
                              selectedTable &&
                              void remove(selectedTable, document._id)
                            }
                            disabled={readOnly}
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

        {selectedTableInfo && selectedTableInfo.indexes.length > 0 && (
          <Card size="sm">
            <CardHeader>
              <CardTitle>索引</CardTitle>
              <CardDescription>表 `{selectedTableInfo.name}` 上的索引定义</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-wrap gap-2">
              {selectedTableInfo.indexes.map((index) => (
                <Badge key={index.name} variant="outline" className="font-mono">
                  {index.name}({index.fields.join(", ")})
                  {index.virtual ? " · virtual" : ""}
                </Badge>
              ))}
            </CardContent>
          </Card>
        )}

        {!readOnly && !selectedTable && (
          <p className="text-xs text-muted-foreground">
            选择左侧的表后可以浏览、搜索、编辑文档。
          </p>
        )}
      </div>
    </div>
  );
}
