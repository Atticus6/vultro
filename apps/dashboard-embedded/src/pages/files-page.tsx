import { useCallback, useEffect, useRef, useState } from "react";
import type { DragEvent } from "react";
import { Badge } from "@vultro/ui/components/badge";
import { Button } from "@vultro/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@vultro/ui/components/card";
import type { DashboardClient, StorageFile } from "../lib/api";
import { errorMessage, formatBytes, formatDateTime } from "../lib/format";

interface FilesPageProps {
  client: DashboardClient;
  readOnly: boolean;
  refreshToken: number;
}

const PAGE_SIZE = 50;

/**
 * 「文件」页：对应 `ctx.storage`。
 *
 * 支持上传（按钮或拖拽）、分页浏览、图片预览、下载和删除。文件内容保存在
 * Durable Object SQLite 里，元数据由 `/_dashboard/api/storage` 提供，和用户
 * 函数里的 `ctx.storage.store/getUrl` 使用同一份数据。
 */
export function FilesPage({ client, readOnly, refreshToken }: FilesPageProps) {
  const [files, setFiles] = useState<StorageFile[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const loadRequest = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++loadRequest.current;
    const isCurrent = () => requestId === loadRequest.current;
    setLoading(true);
    try {
      const response = await client.storageFiles({ limit: PAGE_SIZE, offset });
      if (!isCurrent()) return;
      setFiles(response.files);
      setTotal(response.total);
      setError(null);
    } catch (loadError) {
      if (!isCurrent()) return;
      setError(errorMessage(loadError));
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [client, offset]);

  useEffect(() => {
    void load();
  }, [load, refreshToken]);

  const upload = async (incoming: FileList | File[]) => {
    const list = Array.from(incoming);
    if (list.length === 0) return;

    setUploading(true);
    setError(null);
    let uploaded = 0;
    try {
      for (const file of list) {
        await client.uploadStorageFile(file, file.type || undefined);
        uploaded += 1;
      }
      if (offset === 0) await load();
      else setOffset(0);
    } catch (uploadError) {
      // 部分文件已经上传成功时也要刷新列表，否则界面会遗漏已落盘文件。
      if (uploaded > 0) {
        await load();
        if (offset !== 0) setOffset(0);
      }
      setError(errorMessage(uploadError));
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  };

  const remove = async (file: StorageFile) => {
    if (!window.confirm(`删除文件 ${file._id}？`)) return;
    try {
      await client.deleteStorageFile(file._id);
      if (files.length === 1 && offset >= PAGE_SIZE) {
        setOffset((current) => Math.max(0, current - PAGE_SIZE));
      } else {
        await load();
      }
    } catch (removeError) {
      setError(errorMessage(removeError));
    }
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    if (readOnly || uploading) return;
    if (event.dataTransfer.files.length > 0) {
      void upload(event.dataTransfer.files);
    }
  };

  const pageNumber = Math.floor(offset / PAGE_SIZE) + 1;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <Card size="sm">
      <CardHeader className="gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle>文件存储</CardTitle>
            <CardDescription>
              共 {total} 个文件 · 由 ctx.storage 管理
            </CardDescription>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => void load()}>
              刷新
            </Button>
            <input
              ref={inputRef}
              type="file"
              multiple
              hidden
              onChange={(event) => {
                if (event.target.files) void upload(event.target.files);
              }}
            />
            <Button
              size="sm"
              onClick={() => inputRef.current?.click()}
              disabled={readOnly || uploading}
              title={readOnly ? "Dashboard 处于只读模式" : undefined}
            >
              {uploading ? "上传中…" : "上传文件"}
            </Button>
          </div>
        </div>

        <div
          onDragOver={(event) => {
            event.preventDefault();
            if (!readOnly) setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
          className={[
            "rounded-lg border border-dashed px-4 py-6 text-center text-xs transition-colors",
            dragging
              ? "border-primary bg-primary/5 text-foreground"
              : "border-border/70 text-muted-foreground",
          ].join(" ")}
        >
          {readOnly
            ? "只读模式不能上传文件。"
            : "把文件拖到这里上传，或点击右上角「上传文件」。"}
        </div>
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
                <th className="w-14 px-3 py-2 font-medium">预览</th>
                <th className="px-3 py-2 font-medium">Storage ID</th>
                <th className="w-32 px-3 py-2 font-medium">类型</th>
                <th className="w-24 px-3 py-2 font-medium">大小</th>
                <th className="w-44 px-3 py-2 font-medium">上传时间</th>
                <th className="w-32 px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {loading && files.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-3 py-8 text-center text-muted-foreground">
                    加载中…
                  </td>
                </tr>
              ) : files.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-3 py-8 text-center text-muted-foreground">
                    还没有文件
                  </td>
                </tr>
              ) : (
                files.map((file) => (
                  <tr key={file._id} className="border-t border-border/50 align-middle">
                    <td className="px-3 py-2">
                      {file.contentType?.startsWith("image/") ? (
                        <img
                          src={file.url}
                          alt={file._id}
                          className="h-9 w-9 rounded object-cover"
                          loading="lazy"
                        />
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </td>
                    <td className="px-3 py-2 font-mono">{file._id}</td>
                    <td className="px-3 py-2">
                      <Badge variant="outline">{file.contentType ?? "unknown"}</Badge>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">
                      {formatBytes(file.size)}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-muted-foreground">
                      {formatDateTime(file._creationTime)}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-right">
                      <a
                        href={file.url}
                        target="_blank"
                        rel="noreferrer"
                        className="px-1.5 text-xs text-primary underline-offset-4 hover:underline"
                      >
                        打开
                      </a>
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => void remove(file)}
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
  );
}
