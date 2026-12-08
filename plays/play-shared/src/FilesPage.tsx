import { useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { useMutation, usePaginatedQuery } from "convex/react";
import { Badge } from "@vultro/ui/components/badge";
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
import { Separator } from "@vultro/ui/components/separator";
import { api } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";

/**
 * `files:list` 的返回项。
 *
 * 业务函数在文档之外补了一个 `url`（`ctx.storage.getUrl()` 的结果），
 * 文件被并发删除时它会是 `null`，所以这里必须允许 null。
 */
type FileItem = Doc<"files"> & { url: string | null };

/** 把字节数格式化成可读大小。 */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** 从错误里取出 ConvexError 携带的 message，取不到就退回 Error.message。 */
function messageOf(error: unknown): string {
  if (error && typeof error === "object") {
    const data = (error as { data?: { message?: string } }).data;
    if (data?.message) return data.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/** 上传流程的当前阶段，用来禁用按钮并给出提示。 */
type UploadStage = "idle" | "uploading" | "saving";

/**
 * 文件管理页。
 *
 * 完整演示 `ctx.storage` 的三步上传流程：
 *
 * 1. `generateUploadUrl`（mutation）拿到一次性地址；
 * 2. 直接 `fetch(uploadUrl, { method: "POST", body: file })` 上传字节；
 * 3. `saveFile`（mutation）把 storageId 和标题 / 描述写进 `files` 表。
 *
 * 「改」分两种：改标题用 `rename`（不动字节），换内容用 `replaceFile`
 * （写新字节、改指向、删旧字节）。
 */
export default function FilesPage() {
  /**
   * 文件列表（游标分页，`usePaginatedQuery` 自动累加已加载的页）。
   *
   * 为什么不用 `take(200)`：固定截断会让第 200 个之后的文件彻底不可达——
   * 列表里看不到，也就没法下载 / 编辑 / 删除。
   */
  const {
    results: loaded,
    status: listStatus,
    loadMore,
  } = usePaginatedQuery(api.files.paginated, {}, { initialNumItems: 50 });
  const generateUploadUrl = useMutation(api.files.generateUploadUrl);
  const saveFile = useMutation(api.files.saveFile);
  const rename = useMutation(api.files.rename);
  const replaceFile = useMutation(api.files.replaceFile);
  const remove = useMutation(api.files.remove);
  const clear = useMutation(api.files.clear);

  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [stage, setStage] = useState<UploadStage>("idle");
  const [error, setError] = useState<string | null>(null);
  /** 正在编辑的文件 ID；null 表示没有打开编辑框。 */
  const [editing, setEditing] = useState<Id<"files"> | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editDescription, setEditDescription] = useState("");

  /**
   * 两个隐藏的 `<input type="file">`。
   *
   * 新建和「替换内容」走同一套上传逻辑，但触发源不同，因此各留一个 ref，
   * 避免共用一个 input 时无法区分操作对象。
   */
  const createInputRef = useRef<HTMLInputElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const replacingIdRef = useRef<Id<"files"> | null>(null);

  const all = loaded;

  /**
   * 上传字节并返回 storageId。
   *
   * 抽出来是因为「新建」和「替换」都要用：先要地址，再 POST，最后读响应。
   * 上传失败必须抛错——否则后面 `saveFile` 会收到空 ID。
   */
  async function uploadBytes(file: File): Promise<string> {
    const uploadUrl = await generateUploadUrl();
    const response = await fetch(uploadUrl, {
      method: "POST",
      headers: { "content-type": file.type || "application/octet-stream" },
      body: file,
    });
    if (!response.ok) {
      // 服务端返回 `{ error }`，尽量把原因透出来而不是只报状态码。
      const payload = (await response.json().catch(() => null)) as {
        error?: string;
      } | null;
      throw new Error(payload?.error ?? `上传失败（HTTP ${response.status}）`);
    }
    const result = (await response.json()) as { storageId?: string };
    if (!result.storageId) throw new Error("上传响应缺少 storageId");
    return result.storageId;
  }

  async function handleCreate(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    // 清空 value，否则连续选择同一个文件不会再触发 change。
    event.target.value = "";
    if (!file) return;

    // 先确定最终标题并在**上传之前**校验长度。
    //
    // 否则超长文件名的流程是：上传成功 → saveFile 拒绝 → 留下一份没人
    // 引用的字节（孤儿文件）。先校验可以避免白传一次。
    const effectiveTitle = title.trim() || file.name;
    if (effectiveTitle.length > 200) {
      setError(
        `文件名最多 200 个字符（当前 ${effectiveTitle.length}），请先填写一个更短的名字`,
      );
      return;
    }

    setError(null);
    setStage("uploading");
    try {
      const storageId = await uploadBytes(file);
      setStage("saving");
      await saveFile({
        storageId,
        title: effectiveTitle,
        ...(description.trim() ? { description: description.trim() } : {}),
      });
      setTitle("");
      setDescription("");
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setStage("idle");
    }
  }

  async function handleReplace(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    const id = replacingIdRef.current;
    replacingIdRef.current = null;
    if (!file || !id) return;
    setError(null);
    setStage("uploading");
    try {
      const storageId = await uploadBytes(file);
      setStage("saving");
      await replaceFile({ id, storageId });
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setStage("idle");
    }
  }

  async function handleRename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editing) return;
    // 记住提交时正在编辑的是哪一条。
    //
    // `await` 期间用户可能点开另一条记录的编辑器；直接 `setEditing(null)`
    // 会把那个新开的编辑框关掉，并丢弃用户刚输入的草稿。
    const submitted = editing;
    setError(null);
    try {
      await rename({
        id: submitted,
        title: editTitle,
        ...(editDescription.trim() ? { description: editDescription.trim() } : {}),
      });
      // 只有「当前还在编辑同一条」时才关闭，否则保留用户的后续操作。
      setEditing((current) => (current === submitted ? null : current));
    } catch (caught) {
      setError(messageOf(caught));
    }
  }

  async function handleRemove(file: FileItem) {
    setError(null);
    try {
      await remove({ id: file._id });
      // 删除的正好是正在编辑的那条时，收起编辑框。
      if (editing === file._id) setEditing(null);
    } catch (caught) {
      setError(messageOf(caught));
    }
  }

  async function handleClear() {
    if (all.length === 0) return;
    setError(null);
    try {
      await clear({});
      setEditing(null);
    } catch (caught) {
      setError(messageOf(caught));
    }
  }

  const busy = stage !== "idle";

  return (
    <section className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="flex flex-wrap items-center justify-between gap-3">
            <span>文件</span>
            <span className="flex items-center gap-2">
              <Badge variant="secondary">{all.length} 个文件</Badge>
              <Badge variant="outline">
                {formatSize(all.reduce((sum, file) => sum + file.size, 0))}
              </Badge>
            </span>
          </CardTitle>
          <CardDescription>
            上传后字节存进{" "}
            <code className="rounded-sm bg-surface-card px-1.5 py-0.5">ctx.storage</code>
            ，标题和描述存在{" "}
            <code className="rounded-sm bg-surface-card px-1.5 py-0.5">files</code>{" "}
            表里，两者通过 storageId 关联。
          </CardDescription>
        </CardHeader>

        <CardContent className="space-y-4">
          <form
            className="space-y-2"
            onSubmit={(event) => {
              // 表单本身不提交；点「选择文件」直接开系统文件框。
              event.preventDefault();
              if (!busy) createInputRef.current?.click();
            }}
          >
            <Input
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="文件名（留空则用原始文件名）"
              maxLength={200}
              aria-label="文件名"
              disabled={busy}
            />
            <Input
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="描述（可选）"
              maxLength={2000}
              aria-label="文件描述"
              disabled={busy}
            />
            <Button type="submit" disabled={busy} className="w-full">
              {stage === "uploading"
                ? "上传中…"
                : stage === "saving"
                  ? "保存中…"
                  : "选择文件并上传"}
            </Button>
          </form>

          {error && <p className="text-sm text-destructive">{error}</p>}

          <Separator />

          {listStatus === "LoadingFirstPage" ? (
            <div className="space-y-2 py-2" aria-label="加载中">
              {[0, 1, 2].map((index) => (
                <div key={index} className="h-14 animate-pulse rounded-sm bg-muted" />
              ))}
            </div>
          ) : all.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 border border-dashed border-border px-6 py-12 text-center">
              <div className="grid size-10 place-items-center rounded-sm bg-muted text-lg">
                ⌘
              </div>
              <p className="text-sm text-muted-foreground">
                还没有文件，先上传一个试试。
              </p>
            </div>
          ) : (
            <ul className="space-y-2">
              {all.map((file) => (
                <li
                  key={file._id}
                  className="border border-border px-3 py-2 transition-colors hover:bg-muted/40"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <p className="truncate text-sm font-medium">{file.title}</p>
                      {file.description && (
                        <p className="truncate text-xs text-muted-foreground">
                          {file.description}
                        </p>
                      )}
                      <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        <span>{formatSize(file.size)}</span>
                        <span aria-hidden>·</span>
                        <span className="truncate">
                          {file.contentType?.split(";")[0] ?? "未知类型"}
                        </span>
                        {file.url ? (
                          <a
                            href={file.url}
                            target="_blank"
                            rel="noreferrer"
                            className="text-primary underline-offset-2 hover:underline"
                          >
                            下载
                          </a>
                        ) : (
                          <span className="text-destructive">内容已失效</span>
                        )}
                      </p>
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        onClick={() => {
                          setEditing(file._id);
                          setEditTitle(file.title);
                          setEditDescription(file.description ?? "");
                          setError(null);
                        }}
                      >
                        编辑
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        onClick={() => {
                          // 记住要替换哪一条，文件选完后再执行。
                          replacingIdRef.current = file._id;
                          replaceInputRef.current?.click();
                        }}
                      >
                        换内容
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="text-destructive"
                        disabled={busy}
                        onClick={() => handleRemove(file)}
                      >
                        删除
                      </Button>
                    </div>
                  </div>

                  {editing === file._id && (
                    <form
                      className="mt-3 space-y-2 border-t pt-3"
                      onSubmit={handleRename}
                    >
                      <Input
                        value={editTitle}
                        onChange={(event) => setEditTitle(event.target.value)}
                        placeholder="文件名"
                        maxLength={200}
                        aria-label="编辑文件名"
                      />
                      <Input
                        value={editDescription}
                        onChange={(event) => setEditDescription(event.target.value)}
                        placeholder="描述（留空则清除）"
                        maxLength={2000}
                        aria-label="编辑文件描述"
                      />
                      <div className="flex items-center gap-2">
                        <Button type="submit" size="sm">
                          保存
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => setEditing(null)}
                        >
                          取消
                        </Button>
                      </div>
                    </form>
                  )}
                </li>
              ))}
            </ul>
          )}

          {/*
            「加载更多」只在还有下一页时出现。分页而不是一次性取完，是为了让
            第 200 个之后的文件仍然可达（可下载 / 编辑 / 删除）。
          */}
          {/*
            三种状态分开渲染：`CanLoadMore` 时可点，`LoadingMore` 时显示进度，
            `Exhausted` 时不出现。用 `!==` 判断是因为 `=== "CanLoadMore"`
            会把类型收窄，内部再比较 `LoadingMore` 会被 TS 判为不可能。
          */}
          {listStatus !== "Exhausted" && listStatus !== "LoadingFirstPage" && (
            <Button
              type="button"
              variant="outline"
              className="w-full"
              disabled={listStatus !== "CanLoadMore"}
              onClick={() => loadMore(50)}
            >
              {listStatus === "LoadingMore" ? "加载中…" : "加载更多"}
            </Button>
          )}
        </CardContent>

        <CardFooter className="justify-between gap-3 text-xs text-muted-foreground">
          <span>单文件上限 25MB</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={all.length === 0 || busy}
            onClick={handleClear}
          >
            清空全部
          </Button>
        </CardFooter>
      </Card>

      {/*
        隐藏的文件输入框。
        `accept` 不限制类型——示例要演示任意文件；真实应用可以按需收紧。
      */}
      <input
        ref={createInputRef}
        type="file"
        className="hidden"
        onChange={handleCreate}
        aria-label="选择要上传的文件"
      />
      <input
        ref={replaceInputRef}
        type="file"
        className="hidden"
        onChange={handleReplace}
        aria-label="选择替换内容"
      />
    </section>
  );
}
