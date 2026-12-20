import { useMemo, useRef, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import {
  CircleHelp,
  Copy,
  Download,
  File,
  FolderOpen,
  Pause,
  Play,
  Search,
  Trash2,
  Upload,
} from "lucide-react";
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
import { PageBody, PageHeader } from "@/components/app-shell";
import { ComponentSelector } from "@/components/component-selector";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { PageSkeleton } from "@/components/ui-kit";
import { useDeployment } from "@/lib/deployment";
import { errorMessage, formatBytes, formatTimestamp } from "@/lib/format";
import { useI18n } from "@/lib/i18n";
import type { PaginatedFiles, StorageFile } from "@/lib/system-types";
import { useAsyncResource } from "@/lib/use-async";

/**
 * Files page (official File Storage).
 *
 * Layout: title + component selector + Total Files; action row Lookup by ID / Uploaded at /
 * Upload Files / drag-and-drop upload; fixed table columns ID / Size / Content type /
 * Uploaded at; the empty state shows No files yet + Learn more.
 */
export const Route = createFileRoute("/files")({
  component: FilesPage,
});

const TIME_FILTERS = [
  { value: "all", labelKey: "files.time.any", ms: 0 },
  { value: "1h", labelKey: "files.time.lastHour", ms: 60 * 60 * 1000 },
  { value: "24h", labelKey: "files.time.last24Hours", ms: 24 * 60 * 60 * 1000 },
  { value: "7d", labelKey: "files.time.last7Days", ms: 7 * 24 * 60 * 60 * 1000 },
  { value: "30d", labelKey: "files.time.last30Days", ms: 30 * 24 * 60 * 60 * 1000 },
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
  const { t } = useI18n();
  const client = useConvex();
  const [componentId, setComponentId] = useState("");
  const [page, setPage] = useState(0);
  const [pageSize] = useState(200);
  const [timeFilter, setTimeFilter] = useState<string>("all");
  const [sortAsc, setSortAsc] = useState(false);
  const [paused, setPaused] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [lookupId, setLookupId] = useState("");
  const [dragging, setDragging] = useState(false);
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
    const minTime = TIME_FILTERS.find((entry) => entry.value === timeFilter)?.ms ?? 0;
    const cutoff = minTime > 0 ? Date.now() - minTime : 0;
    const lookup = lookupId.trim();
    const filtered = (files.data?.page ?? []).filter(
      (file) =>
        (!cutoff || file._creationTime >= cutoff) && (!lookup || file._id === lookup),
    );
    return filtered.sort((a, b) =>
      sortAsc ? a._creationTime - b._creationTime : b._creationTime - a._creationTime,
    );
  }, [files.data?.page, timeFilter, sortAsc, lookupId]);

  async function refresh() {
    files.reload();
    numFiles.reload();
  }

  async function uploadFiles(fileList: FileList | File[] | null) {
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
          throw new Error(
            t("files.actionFailed", {
              message: `Failed to upload ${file.name}: HTTP ${response.status} ${text}`,
            }),
          );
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

  if (!files.data) {
    if (files.error) {
      return (
        <PageBody wide>
          <p className="text-sm text-destructive">
            {t("files.loadFailed", { message: files.error.message })}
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
        title={t("files.title")}
        description={t("files.total", {
          count: (numFiles.data ?? 0).toLocaleString(),
        })}
        accessory={
          <ComponentSelector
            value={componentId}
            onChange={(next) => {
              setComponentId(next);
              setPage(0);
              setSelected(new Set());
            }}
            className="w-56"
          />
        }
      />
      <PageBody wide>
        <div className="flex flex-wrap items-center gap-2">
          {/* Full width on phones so the lookup field does not leave a ragged column. */}
          <div className="relative w-full sm:w-64">
            <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              aria-label={t("files.lookupPlaceholder")}
              className="h-8 pl-7"
              placeholder={t("files.lookupPlaceholder")}
              value={lookupId}
              onChange={(event) => setLookupId(event.target.value)}
            />
          </div>
          <select
            aria-label={t("files.uploadedAt")}
            disabled={lookupId.trim().length > 0}
            className="h-8 rounded-sm border border-input bg-muted px-2 text-sm disabled:opacity-50"
            value={timeFilter}
            onChange={(event) => setTimeFilter(event.target.value)}
          >
            {TIME_FILTERS.map((entry) => (
              <option key={entry.value} value={entry.value}>
                {t("files.uploadedAtOption", { label: t(entry.labelKey) })}
              </option>
            ))}
          </select>

          <input
            ref={fileInput}
            type="file"
            multiple
            className="hidden"
            onChange={(event) => void uploadFiles(event.target.files)}
          />
          <div className="ml-auto flex items-center gap-2">
            <Button
              size="sm"
              disabled={permissions.isReadOnly || uploading}
              onClick={() => fileInput.current?.click()}
            >
              <Upload />
              {uploading ? t("files.uploading") : t("files.upload")}
            </Button>
            {/* Drag and drop has no meaning on touch screens, so the hint is desktop-only. */}
            <span className="hidden text-xs text-muted-foreground sm:inline">
              {t("files.dragHint")}
            </span>
            {selected.size > 0 ? (
              <Button
                variant="destructive"
                size="sm"
                disabled={permissions.isReadOnly}
                onClick={() => setDeleteOpen(true)}
              >
                <Trash2 />
                {t("files.deleteCount", { count: selected.size })}
              </Button>
            ) : null}
          </div>
        </div>

        {error ? (
          <p className="text-sm text-destructive">
            {t("files.actionFailed", { message: error })}
          </p>
        ) : null}
        <div
          className={`min-h-[43rem] overflow-hidden rounded-lg border ${
            dragging
              ? "border-primary bg-primary/5"
              : "border-border dark:border-white/20"
          }`}
          onDragOver={(event) => {
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragging(false);
            void uploadFiles(event.dataTransfer.files);
          }}
        >
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-8">
                  <Checkbox
                    aria-label={t("files.selectAll")}
                    checked={allSelected}
                    onCheckedChange={(checked: boolean) => {
                      setSelected(
                        checked ? new Set(rows.map((file) => file._id)) : new Set(),
                      );
                    }}
                  />
                </TableHead>
                <TableHead>
                  <span className="inline-flex items-center gap-1">
                    {t("files.id")}
                    <span title={t("files.idHelp")} className="text-muted-foreground">
                      <CircleHelp className="size-3" />
                    </span>
                  </span>
                </TableHead>
                <TableHead>{t("files.size")}</TableHead>
                <TableHead>{t("files.contentType")}</TableHead>
                <TableHead>
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 hover:text-foreground"
                    onClick={() => setSortAsc((value) => !value)}
                  >
                    {t("files.uploadedAtColumn")}
                    <span className="text-[10px]">{sortAsc ? "↑" : "↓"}</span>
                  </button>
                </TableHead>
                <TableHead className="w-28 text-right">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setPaused((value) => !value)}
                  >
                    {paused ? <Play /> : <Pause />}
                    {paused ? t("common.resume") : t("common.pause")}
                  </Button>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={6} className="p-0">
                    {(numFiles.data ?? 0) === 0 &&
                    !lookupId.trim() &&
                    timeFilter === "all" ? (
                      <div className="flex flex-col items-center gap-3 py-20 text-center">
                        <div className="flex size-12 items-center justify-center rounded-lg bg-muted text-foreground">
                          <File className="size-6" />
                        </div>
                        <div className="flex flex-col gap-1">
                          <p className="text-base font-medium">
                            {t("files.noFilesTitle")}
                          </p>
                          <p className="text-sm text-muted-foreground">
                            {t("files.noFilesDescription")}
                          </p>
                        </div>
                        <a
                          href="https://docs.convex.dev/file-storage"
                          target="_blank"
                          rel="noreferrer"
                          className="text-sm text-primary underline-offset-4 hover:underline"
                        >
                          {t("files.learnMore")}
                        </a>
                      </div>
                    ) : (
                      <p className="py-8 text-center text-sm text-muted-foreground">
                        {t("files.noMatch")}
                      </p>
                    )}
                  </TableCell>
                </TableRow>
              ) : (
                rows.map((file) => (
                  <TableRow key={file._id}>
                    <TableCell>
                      <Checkbox
                        aria-label={t("files.selectFile", { id: file._id })}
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
                    <TableCell>
                      <span className="inline-flex items-center gap-1">
                        <span className="font-mono text-xs" title={file._id}>
                          {file._id}
                        </span>
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label={t("files.copyIdFor", { name: file._id })}
                          title={t("files.copyId")}
                          onClick={() => {
                            void navigator.clipboard.writeText(file._id);
                          }}
                        >
                          <Copy />
                        </Button>
                      </span>
                    </TableCell>
                    <TableCell className="text-xs tabular-nums">
                      {formatBytes(file.size)}
                    </TableCell>
                    <TableCell className="text-xs">
                      {file.contentType ?? "application/octet-stream"}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {formatTimestamp(file._creationTime)}
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center justify-end gap-1">
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label={t("files.downloadFor", { name: file._id })}
                          title={t("files.download")}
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
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label={t("files.deleteFileFor", { name: file._id })}
                          title={t("files.deleteFile")}
                          disabled={permissions.isReadOnly}
                          onClick={() => {
                            setSelected(new Set([file._id]));
                            setDeleteOpen(true);
                          }}
                        >
                          <Trash2 />
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>

        {paused ? <Badge variant="outline">{t("files.livePaused")}</Badge> : null}
      </PageBody>

      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={t(
          selected.size === 1 ? "files.deleteTitle.one" : "files.deleteTitle.other",
          { count: selected.size },
        )}
        description={t("files.deleteDescription")}
        confirmLabel={t("common.delete")}
        agentConfirm={t("agent.confirm.deleteFiles", { count: selected.size })}
        destructive
        pending={busy}
        onConfirm={removeSelected}
      />
    </>
  );
}
