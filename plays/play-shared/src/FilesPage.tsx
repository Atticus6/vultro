import { useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { useMutation, usePaginatedQuery } from "convex/react";
import { Button } from "@vultro/ui/components/button";
import { Input } from "@vultro/ui/components/input";
import { api } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";

/**
 * Item returned by `files:list`.
 *
 * The business function adds a `url` on top of the document (the result of
 * `ctx.storage.getUrl()`); it is `null` when the file was deleted concurrently,
 * so null must be allowed here.
 */
type FileItem = Doc<"files"> & { url: string | null };

/** Format a byte count as a human-readable size. */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Pull the message out of a ConvexError, falling back to Error.message. */
function messageOf(error: unknown): string {
  if (error && typeof error === "object") {
    const data = (error as { data?: { message?: string } }).data;
    if (data?.message) return data.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/** Current upload stage; used to disable buttons and show a status label. */
type UploadStage = "idle" | "uploading" | "saving";

/**
 * File management page.
 *
 * Walks through the full three-step `ctx.storage` upload flow:
 *
 * 1. `generateUploadUrl` (mutation) returns a one-time upload URL;
 * 2. `fetch(uploadUrl, { method: "POST", body: file })` uploads the bytes;
 * 3. `saveFile` (mutation) writes the storageId plus title / description into
 *    the `files` table.
 *
 * There are two kinds of edits: `rename` changes the title without touching the
 * bytes, while `replaceFile` swaps the content (write new bytes, repoint the
 * document, delete the old bytes).
 */
export default function FilesPage() {
  /**
   * File list (cursor pagination; `usePaginatedQuery` accumulates loaded pages).
   *
   * A fixed `take(200)` truncation would make files past the 200th unreachable —
   * they would not appear in the list, so they could not be downloaded, edited,
   * or deleted.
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
  /** Id of the file being edited; null means no editor is open. */
  const [editing, setEditing] = useState<Id<"files"> | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editDescription, setEditDescription] = useState("");

  /**
   * Two hidden `<input type="file">` elements.
   *
   * Creating a file and replacing content share the same upload logic but are
   * triggered from different places, so each keeps its own ref; a shared input
   * could not tell which operation it belongs to.
   */
  const createInputRef = useRef<HTMLInputElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const replacingIdRef = useRef<Id<"files"> | null>(null);

  const all = loaded;
  const totalBytes = all.reduce((sum, file) => sum + file.size, 0);

  /**
   * Upload the bytes and return the storageId.
   *
   * Extracted because both "create" and "replace" need it: request a URL, POST
   * the bytes, then read the response. Upload failures must throw, otherwise the
   * following `saveFile` would receive an empty id.
   */
  async function uploadBytes(file: File): Promise<string> {
    const uploadUrl = await generateUploadUrl();
    const response = await fetch(uploadUrl, {
      method: "POST",
      headers: { "content-type": file.type || "application/octet-stream" },
      body: file,
    });
    if (!response.ok) {
      // The server returns `{ error }`; surface the reason instead of just the
      // status code when possible.
      const payload = (await response.json().catch(() => null)) as {
        error?: string;
      } | null;
      throw new Error(payload?.error ?? `Upload failed (HTTP ${response.status})`);
    }
    const result = (await response.json()) as { storageId?: string };
    if (!result.storageId) throw new Error("Upload response is missing storageId");
    return result.storageId;
  }

  async function handleCreate(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    // Clear the value; otherwise picking the same file twice fires no change event.
    event.target.value = "";
    if (!file) return;

    // Resolve the final title and validate its length **before** uploading.
    //
    // Otherwise an over-long file name would upload successfully, be rejected by
    // saveFile, and leave behind unreferenced bytes (an orphan file). Validating
    // first avoids a wasted upload.
    const effectiveTitle = title.trim() || file.name;
    if (effectiveTitle.length > 200) {
      setError(
        `File title cannot exceed 200 characters (currently ${effectiveTitle.length}); enter a shorter name first`,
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
    // Remember which record was being edited when the form was submitted.
    //
    // During the `await` the user may open the editor of another record; calling
    // `setEditing(null)` unconditionally would close that new editor and discard
    // the draft just typed.
    const submitted = editing;
    setError(null);
    try {
      await rename({
        id: submitted,
        title: editTitle,
        ...(editDescription.trim() ? { description: editDescription.trim() } : {}),
      });
      // Only close the editor if it still shows the same record; otherwise keep
      // whatever the user has since opened.
      setEditing((current) => (current === submitted ? null : current));
    } catch (caught) {
      setError(messageOf(caught));
    }
  }

  async function handleRemove(file: FileItem) {
    setError(null);
    try {
      await remove({ id: file._id });
      // Collapse the editor if the deleted file is the one being edited.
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
    /*
      Same hairline-block structure as the todo panel: header, composer, rows
      and footer separated by 1px rules, no floating card, no shadows.
    */
    <section className="border-x border-b border-border">
      <div className="border-b border-border px-3 py-3 sm:px-4">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <h2 className="text-base font-bold">Files</h2>
          <div className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
            <span>
              {all.length} {all.length === 1 ? "file" : "files"}
            </span>
            <span aria-hidden className="text-border">
              ·
            </span>
            <span>{formatSize(totalBytes)}</span>
          </div>
        </div>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Bytes live in{" "}
          <code className="rounded-sm bg-surface-card px-1 py-0.5">ctx.storage</code>;
          title and description live in the{" "}
          <code className="rounded-sm bg-surface-card px-1 py-0.5">files</code> table. The
          two are linked by storageId.
        </p>
      </div>

      <form
        className="flex flex-col gap-2 border-b border-border px-3 py-3 sm:flex-row sm:items-center sm:px-4"
        onSubmit={(event) => {
          // The form itself does not submit; the button opens the native file picker.
          event.preventDefault();
          if (!busy) createInputRef.current?.click();
        }}
      >
        <Input
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="File title (optional)"
          maxLength={200}
          aria-label="File title"
          disabled={busy}
          className="h-9 flex-1"
        />
        <Input
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          placeholder="Description (optional)"
          maxLength={2000}
          aria-label="File description"
          disabled={busy}
          className="h-9 flex-1"
        />
        <Button type="submit" className="h-9 shrink-0" disabled={busy}>
          {stage === "uploading"
            ? "Uploading…"
            : stage === "saving"
              ? "Saving…"
              : "Choose a file and upload"}
        </Button>
      </form>

      {error && (
        <p className="border-b border-border px-3 py-2 text-xs text-destructive sm:px-4">
          [x] {error}
        </p>
      )}

      {listStatus === "LoadingFirstPage" ? (
        <div aria-label="Loading">
          {[0, 1, 2].map((index) => (
            <div
              key={index}
              className="flex flex-col gap-1.5 border-b border-border px-3 py-3 last:border-b-0 sm:px-4"
            >
              <div className="h-3 w-48 animate-pulse bg-muted" />
              <div className="h-3 w-24 animate-pulse bg-muted" />
            </div>
          ))}
        </div>
      ) : all.length === 0 ? (
        <div className="px-3 py-10 sm:px-4">
          <p className="text-sm">
            <span aria-hidden className="text-muted-foreground">
              [+]
            </span>{" "}
            No files yet — upload one to get started.
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            Up to 25 MB per file. The bytes go straight to storage; only the metadata is
            written to the database.
          </p>
        </div>
      ) : (
        <ul>
          {all.map((file) => (
            <li
              key={file._id}
              className="border-b border-border transition-colors last:border-b-0 hover:bg-surface-soft"
            >
              <div className="flex flex-wrap items-start justify-between gap-3 px-3 py-2.5 sm:px-4">
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="truncate text-sm font-medium">{file.title}</p>
                  {file.description && (
                    <p className="truncate text-xs text-muted-foreground">
                      {file.description}
                    </p>
                  )}
                  <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground tabular-nums">
                    <span>{formatSize(file.size)}</span>
                    <span aria-hidden className="text-border">
                      ·
                    </span>
                    <span className="truncate">
                      {file.contentType?.split(";")[0] ?? "unknown type"}
                    </span>
                    <span aria-hidden className="text-border">
                      ·
                    </span>
                    {file.url ? (
                      <a
                        href={file.url}
                        target="_blank"
                        rel="noreferrer"
                        className="underline decoration-1 underline-offset-4 hover:text-foreground"
                      >
                        Download
                      </a>
                    ) : (
                      <span className="text-destructive">Content unavailable</span>
                    )}
                  </p>
                </div>

                <div className="flex shrink-0 items-center gap-0.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={busy}
                    onClick={() => {
                      setEditing(file._id);
                      setEditTitle(file.title);
                      setEditDescription(file.description ?? "");
                      setError(null);
                    }}
                  >
                    Edit
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={busy}
                    onClick={() => {
                      // Remember which record to replace; the swap runs once a
                      // file has been picked.
                      replacingIdRef.current = file._id;
                      replaceInputRef.current?.click();
                    }}
                  >
                    Replace content
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                    disabled={busy}
                    onClick={() => handleRemove(file)}
                  >
                    Delete
                  </Button>
                </div>
              </div>

              {editing === file._id && (
                <form
                  className="space-y-2 border-t border-border bg-surface-soft px-3 py-3 sm:px-4"
                  onSubmit={handleRename}
                >
                  <Input
                    value={editTitle}
                    onChange={(event) => setEditTitle(event.target.value)}
                    placeholder="File title"
                    maxLength={200}
                    aria-label="Edit file title"
                    className="h-9"
                  />
                  <Input
                    value={editDescription}
                    onChange={(event) => setEditDescription(event.target.value)}
                    placeholder="Description (leave empty to clear)"
                    maxLength={2000}
                    aria-label="Edit file description"
                    className="h-9"
                  />
                  <div className="flex items-center gap-2">
                    <Button type="submit" className="h-9">
                      Save
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      className="h-9"
                      onClick={() => setEditing(null)}
                    >
                      Cancel
                    </Button>
                  </div>
                </form>
              )}
            </li>
          ))}
        </ul>
      )}

      {/*
        "Load more" only appears while another page exists. Pagination instead of
        fetching everything keeps files past the 200th reachable (downloadable /
        editable / deletable).

        The three states render separately: clickable for `CanLoadMore`, progress
        for `LoadingMore`, hidden for `Exhausted`. The check uses `!==` because
        `=== "CanLoadMore"` narrows the type, and comparing against `LoadingMore`
        inside that branch would be flagged by TS as impossible.
      */}
      {listStatus !== "Exhausted" && listStatus !== "LoadingFirstPage" && (
        <div className="border-b border-border px-3 py-3 sm:px-4">
          <Button
            type="button"
            variant="outline"
            className="h-9 w-full"
            disabled={listStatus !== "CanLoadMore"}
            onClick={() => loadMore(50)}
          >
            {listStatus === "LoadingMore" ? "Loading…" : "Load more"}
          </Button>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-3 py-2 text-xs text-muted-foreground sm:px-4">
        <span>Newest first · 50 per page</span>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="-mr-1 text-muted-foreground"
          disabled={all.length === 0 || busy}
          onClick={handleClear}
        >
          Clear all
        </Button>
      </div>

      {/*
        Hidden file inputs.
        `accept` does not restrict file types — the demo accepts any file; a real
        app can tighten this as needed.
      */}
      <input
        ref={createInputRef}
        type="file"
        className="hidden"
        onChange={handleCreate}
        aria-label="Choose a file to upload"
      />
      <input
        ref={replaceInputRef}
        type="file"
        className="hidden"
        onChange={handleReplace}
        aria-label="Choose replacement content"
      />
    </section>
  );
}
