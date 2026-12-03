import { useEffect, useMemo, useRef, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { Download, FolderOpen, Pause, Play, Search, Trash2, Upload } from "lucide-react";
import { useConvex, useMutation } from "convex/react";
import { Badge } from "@vultro/ui/components/badge";
import { Button } from "@vultro/ui/components/button";
import { Checkbox } from "@vultro/ui/components/checkbox";
import { Input } from "@vultro/ui/components/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@vultro/ui/components/table";
import { EmptyState, PageBody, PageHeader } from "@/components/app-shell";
import { ComponentSelector } from "@/components/component-selector";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { JsonBlock, PageSkeleton, Pagination } from "@/components/ui-kit";
import { useDeployment } from "@/lib/deployment";
import { errorMessage, formatBytes, formatTimestamp, shortId } from "@/lib/format";
import type { PaginatedFiles, StorageFile } from "@/lib/system-types";
import { useAsyncResource } from "@/lib/use-async";

/**
 * Files 页。
 *
 * 对齐官方 dashboard 的 FileStorageView：
 * - 组件选择、按 ID 查找、上传时间过滤、排序、暂停；
 * - 上传文件（先向 `_system/frontend/fileStorageV2:generateUploadUrl`
 *   取一次性 URL，再 POST 原始字节）；
 * - 多选删除（`deleteFiles`，会同时清理 R2 / blob 与 SQLite 元数据）。
 *
 * 文件元数据不是文档表，写入后不会自动触发订阅更新，因此这里用
 * `client.query` + 轮询 / 手动 reload。
 */
export const Route = createFileRoute("/files")({
  component: FilesPage,
});

const TIME_FILTERS = [
  { value: "all", label: "Any time", ms: 0 },
  { value: "1h", label: "Last hour", ms: 60 * 60 * 1000 },
  { value: "24h", label: "Last 24 hours", ms: 24 * 60 * 60 * 1000 },
  { value: "7d", label: "Last 7 days", ms: 7 * 24 * 60 * 60 * 1000 },
  { value: "30d", label: "Last 30 days", ms: 30 * 24 * 60 * 60 * 1000 },
] as const;

function resolveUrl(base: string, url: string): string {
  try {
    return new URL(url, base.endsWith("/") ? base : `${base}/`).toString();
  } catch {
    return url;
  }
}

function FilesPage() {
  const { target, permissions } = useDeployment();
  const client = useConvex();
  const [componentId, setComponentId] = useState("");
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(50);
  const [search, setSearch] = useState("");
  const [timeFilter, setTimeFilter] = useState<string>("all");
  const [sortAsc, setSortAsc] = useState(false);
  const [paused, setPaused] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [lookupId, setLookupId] = useState("");
  const [lookupResult, setLookupResult] = useState<StorageFile | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const filesArgs = useMemo(
    () => ({
      paginationOpts: { numItems: pageSize, cursor: String(page * pageSize) },
      ...(componentId ? { componentId } : {}),
    }),
    [componentId, page, pageSize],
  );

  const files = useAsyncResource(
    () =>
      client.query(
        "_system/frontend/fileStorageV2:fileMetadata" as never,
        filesArgs as never,
      ) as unknown as Promise<PaginatedFiles>,
    [client, JSON.stringify(filesArgs)],
    { intervalMs: paused ? undefined : 2_000 },
  );
  const numFiles = useAsyncResource(
    () =>
      client.query(
        "_system/frontend/fileStorageV2:numFiles" as never,
        (componentId ? { componentId } : {}) as never,
      ) as unknown as Promise<number>,
    [client, componentId],
    { intervalMs: paused ? undefined : 2_000 },
  );

  const generateUploadUrl = useMutation(
    "_system/frontend/fileStorageV2:generateUploadUrl" as never,
  ) as unknown as (args: Record<string, unknown>) => Promise<string>;
  const deleteFiles = useMutation(
    "_system/frontend/fileStorageV2:deleteFiles" as never,
  ) as unknown as (args: Record<string, unknown>) => Promise<unknown>;

  const rows = useMemo(() => {
    const query = search.trim().toLowerCase();
    const minTime = TIME_FILTERS.find((entry) => entry.value === timeFilter)?.ms ?? 0;
    const cutoff = minTime > 0 ? Date.now() - minTime : 0;
    const filtered = (files.data?.page ?? []).filter((file) => {
      if (cutoff && file._creationTime < cutoff) return false;
      if (!query) return true;
      return (
        file._id.toLowerCase().includes(query) ||
        (file.contentType ?? "").toLowerCase().includes(query)
      );
    });
    return filtered.sort((a, b) =>
      sortAsc ? a._creationTime - b._creationTime : b._creationTime - a._creationTime,
    );
  }, [files.data?.page, search, timeFilter, sortAsc]);

  // 翻页 / 切换组件时清空勾选，避免删除上一页看不到的文件。
  useEffect(() => {
    setSelected(new Set());
  }, [page, pageSize, componentId]);

  async function refresh() {
    files.reload();
    numFiles.reload();
  }

  async function uploadFiles(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) return;
    setUploading(true);
    setError(null);
    try {
      for (const file of Array.from(fileList)) {
        const uploadUrl = await generateUploadUrl(componentId ? { componentId } : {});
        const response = await fetch(resolveUrl(target!.url, uploadUrl), {
          method: "POST",
          headers: file.type ? { "content-type": file.type } : {},
          body: file,
        });
        if (!response.ok) {
          const text = await response.text();
          throw new Error(`上传 ${file.name} 失败：HTTP ${response.status} ${text}`);
        }
      }
      await refresh();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setUploading(false);
      if (fileInput.current) fileInput.current.value = "";
    }
  }

  async function removeSelected() {
    setBusy(true);
    setError(null);
    try {
      await deleteFiles({
        storageIds: [...selected],
        ...(componentId ? { componentId } : {}),
      });
      setSelected(new Set());
      setDeleteOpen(false);
      await refresh();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  async function lookup() {
    const id = lookupId.trim();
    if (!id) return;
    setLookupError(null);
    setLookupResult(null);
    try {
      const result = await (
        client.query as unknown as (
          path: string,
          args: Record<string, unknown>,
        ) => Promise<StorageFile | null>
      )("_system/frontend/fileStorageV2:getFile", {
        storageId: id,
        ...(componentId ? { componentId } : {}),
      });
      if (!result) {
        setLookupError("没有找到这个 storage ID。");
        return;
      }
      setLookupResult(result);
    } catch (cause) {
      setLookupError(errorMessage(cause));
    }
  }

  if (!files.data) {
    if (files.error) {
      return (
        <PageBody>
          <p className="text-sm text-destructive">
            读取文件列表失败：{files.error.message}
          </p>
        </PageBody>
      );
    }
    return <PageSkeleton />;
  }

  const allSelected = rows.length > 0 && rows.every((file) => selected.has(file._id));

  return (
    <>
      <PageHeader
        icon={FolderOpen}
        title="Files"
        description={`${(numFiles.data ?? 0).toLocaleString()} 个文件 · ctx.storage`}
        actions={
          <>
            <input
              ref={fileInput}
              type="file"
              multiple
              className="hidden"
              onChange={(event) => void uploadFiles(event.target.files)}
            />
            <Button
              size="sm"
              disabled={permissions.isReadOnly || uploading}
              onClick={() => fileInput.current?.click()}
            >
              <Upload />
              {uploading ? "上传中…" : "Upload Files"}
            </Button>
          </>
        }
      />
      <PageBody>
        <div className="flex flex-wrap items-end gap-2">
          <ComponentSelector
            value={componentId}
            onChange={(next) => {
              setComponentId(next);
              setPage(0);
              setSelected(new Set());
            }}
            className="w-56 self-end"
          />

          <div className="flex flex-col gap-1">
            <label className="text-xs text-muted-foreground">Lookup by ID</label>
            <div className="flex gap-1">
              <Input
                className="h-8 w-64 font-mono text-xs"
                placeholder="storageId"
                value={lookupId}
                onChange={(event) => setLookupId(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void lookup();
                }}
              />
              <Button variant="outline" size="sm" onClick={() => void lookup()}>
                <Search />
              </Button>
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <label className="text-xs text-muted-foreground">Uploaded at</label>
            <select
              className="h-8 rounded-lg border border-input bg-transparent px-2 text-sm"
              value={timeFilter}
              onChange={(event) => setTimeFilter(event.target.value)}
            >
              {TIME_FILTERS.map((entry) => (
                <option key={entry.value} value={entry.value}>
                  {entry.label}
                </option>
              ))}
            </select>
          </div>

          <div className="flex flex-col gap-1">
            <label className="text-xs text-muted-foreground">Search</label>
            <Input
              className="h-8 w-48"
              placeholder="ID / MIME"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>

          <Button
            variant="outline"
            size="sm"
            onClick={() => setSortAsc((value) => !value)}
          >
            {sortAsc ? "Oldest first" : "Newest first"}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setPaused((value) => !value)}
          >
            {paused ? <Play /> : <Pause />}
            {paused ? "Resume" : "Pause"}
          </Button>
          <Button
            variant="destructive"
            size="sm"
            className="ml-auto"
            disabled={selected.size === 0 || permissions.isReadOnly}
            onClick={() => setDeleteOpen(true)}
          >
            <Trash2 />
            删除 {selected.size || ""}
          </Button>
        </div>

        {error ? <p className="text-sm text-destructive">操作失败：{error}</p> : null}
        {lookupError ? <p className="text-sm text-destructive">{lookupError}</p> : null}
        {lookupResult ? (
          <div className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-xs">{lookupResult._id}</span>
              <Button
                variant="outline"
                size="sm"
                nativeButton={false}
                render={
                  <a
                    href={resolveUrl(target!.url, lookupResult.url)}
                    target="_blank"
                    rel="noreferrer"
                  />
                }
              >
                <Download />
                下载
              </Button>
            </div>
            <JsonBlock value={lookupResult} maxHeight="10rem" />
          </div>
        ) : null}

        {rows.length === 0 ? (
          <EmptyState
            icon={FolderOpen}
            title={search || timeFilter !== "all" ? "没有匹配的文件" : "还没有文件"}
            description={
              search || timeFilter !== "all"
                ? "调整搜索关键词或上传时间。"
                : "点击 Upload Files，或在业务函数里调用 ctx.storage.store()。"
            }
          />
        ) : (
          <div className="overflow-hidden rounded-xl border border-border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-8">
                    <Checkbox
                      aria-label="全选当前页"
                      checked={allSelected}
                      onCheckedChange={(checked: boolean) => {
                        setSelected(
                          checked ? new Set(rows.map((file) => file._id)) : new Set(),
                        );
                      }}
                    />
                  </TableHead>
                  <TableHead>Storage ID</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead className="text-right">Size</TableHead>
                  <TableHead>Uploaded</TableHead>
                  <TableHead>SHA-256</TableHead>
                  <TableHead className="w-8" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((file) => (
                  <TableRow key={file._id}>
                    <TableCell>
                      <Checkbox
                        aria-label={`选择 ${file._id}`}
                        checked={selected.has(file._id)}
                        onCheckedChange={(checked: boolean) => {
                          setSelected((current) => {
                            const next = new Set(current);
                            if (checked) next.add(file._id);
                            else next.delete(file._id);
                            return next;
                          });
                        }}
                      />
                    </TableCell>
                    <TableCell className="font-mono text-xs" title={file._id}>
                      {shortId(file._id)}
                    </TableCell>
                    <TableCell className="text-xs">
                      {file.contentType ?? "application/octet-stream"}
                    </TableCell>
                    <TableCell className="text-right text-xs tabular-nums">
                      {formatBytes(file.size)}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {formatTimestamp(file._creationTime)}
                    </TableCell>
                    <TableCell
                      className="max-w-40 truncate font-mono text-[11px] text-muted-foreground"
                      title={file.sha256}
                    >
                      {file.sha256.slice(0, 16)}…
                    </TableCell>
                    <TableCell>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label="下载文件"
                        title="下载文件"
                        nativeButton={false}
                        render={
                          <a
                            href={resolveUrl(target!.url, file.url)}
                            target="_blank"
                            rel="noreferrer"
                            download
                          />
                        }
                      >
                        <Download />
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}

        <div className="flex items-center justify-between gap-2">
          <select
            aria-label="每页文件数"
            className="h-8 rounded-lg border border-input bg-transparent px-2 text-sm"
            value={pageSize}
            onChange={(event) => {
              setPageSize(Number(event.target.value));
              setPage(0);
            }}
          >
            {[25, 50, 100, 200].map((size) => (
              <option key={size} value={size}>
                每页 {size}
              </option>
            ))}
          </select>
          <Pagination
            page={page}
            hasPrevious={page > 0}
            hasNext={!files.data.isDone && rows.length > 0}
            onPrevious={() => setPage((value) => Math.max(0, value - 1))}
            onNext={() => setPage((value) => value + 1)}
            total={numFiles.data}
          />
        </div>

        {paused ? <Badge variant="outline">实时刷新已暂停</Badge> : null}
      </PageBody>

      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={`删除 ${selected.size} 个文件？`}
        description="会同时删除文件字节与元数据；引用了这些 storageId 的业务表不会自动更新。"
        confirmLabel="删除"
        destructive
        pending={busy}
        onConfirm={removeSelected}
      />
    </>
  );
}
