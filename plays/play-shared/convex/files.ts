import { ConvexError, v } from "convex/values";
// Use the official validator instead of hand-writing `v.object({ cursor, numItems })`:
// `usePaginatedQuery` injects extra fields such as `id` / `endCursor`, which a
// strict hand-written object validator rejects as unexpected fields (reproduced).
import { paginationOptsValidator } from "convex/server";
import { mutation, query } from "./_generated/server";

/**
 * File management example: CRUD over `ctx.storage`.
 *
 * This is the canonical Convex file storage flow, in three steps:
 *
 * 1. `generateUploadUrl()` (mutation) — get a one-time upload URL;
 * 2. `fetch(url, { method: "POST", body: file })` — upload the bytes and receive
 *    a `storageId`;
 * 3. `saveFile()` (mutation) — write the `storageId` plus display metadata into
 *    the `files` table.
 *
 * Why a separate `files` table: `ctx.storage` only holds bytes and system
 * metadata such as `contentType` / `size` / `sha256`, not business fields
 * (title, description, uploader). Official Convex follows the same pattern — a
 * regular table references the `storageId`.
 *
 * "Update" here means **replacing content**: `replaceFile` stores the new file,
 * repoints the document at the new `storageId`, then deletes the old file. The
 * order matters — deleting first would leave the document pointing at a
 * nonexistent id if a later step failed.
 */

/** Maximum title length; aligned with the todo limit style to keep limits consistent. */
const MAX_TITLE_LENGTH = 200;

/** Maximum description length. */
const MAX_DESCRIPTION_LENGTH = 2000;

/**
 * List files page by page, newest first.
 *
 * Cursor pagination instead of `take(200)` keeps files past the 200th
 * reachable — a fixed truncation would hide them from the list, making them
 * impossible to download, edit, or delete.
 *
 * `paginationOpts` matches the official Convex shape (`{ cursor, numItems }`)
 * and returns `{ page, isDone, continueCursor }`, so the frontend can reuse the
 * same pattern.
 */
export const paginated = query({
  args: {
    // Official validator: its shape exactly matches the fields usePaginatedQuery injects.
    paginationOpts: paginationOptsValidator,
  },
  handler: async (ctx, args) => {
    const numItems = Math.min(Math.max(args.paginationOpts.numItems, 1), 200);
    const cursor = args.paginationOpts.cursor ?? "";
    // Paginate over the `by_createdAt` index; the cursor is the `createdAt` of the
    // last item on the previous page. Several files can share a millisecond, so
    // `_id` is the tiebreaker for a stable order.
    const result = await ctx.db
      .query("files")
      .withIndex("by_createdAt")
      .order("desc")
      .paginate({ cursor: cursor || null, numItems });

    const page = await Promise.all(
      result.page.map(async (file) => ({
        ...file,
        // `getUrl()` is allowed in a query (metadata only, no byte reads); it
        // returns null when the file was deleted concurrently, and the frontend
        // shows "unavailable" instead of erroring.
        url: await ctx.storage.getUrl(file.storageId),
      })),
    );
    return { page, isDone: result.isDone, continueCursor: result.continueCursor };
  },
});

/**
 * List the 200 newest files (unpaginated).
 *
 * Kept for existing callers (tests, scripts, the dashboard); pages should use
 * `paginated`, otherwise files past the 200th are unreachable.
 */
export const list = query({
  args: {},
  handler: async (ctx) => {
    const files = await ctx.db.query("files").order("desc").take(200);
    return Promise.all(
      files.map(async (file) => ({
        ...file,
        url: await ctx.storage.getUrl(file.storageId),
      })),
    );
  },
});

/** Read one file's metadata plus download URL; returns null when missing. */
export const get = query({
  args: { id: v.id("files") },
  handler: async (ctx, args) => {
    const file = await ctx.db.get(args.id);
    if (!file) return null;
    return { ...file, url: await ctx.storage.getUrl(file.storageId) };
  },
});

/**
 * Generate a one-time upload URL.
 *
 * The client then calls `fetch(url, { method: "POST", body: file })` and reads
 * `{ storageId }` from the response. The token is single-use and expires after
 * one hour (see core's storage.ts).
 */
export const generateUploadUrl = mutation({
  args: {},
  handler: async (ctx) => ctx.storage.generateUploadUrl(),
});

/**
 * Check whether `storageId` is already referenced by another `files` record.
 *
 * Why this is required: `ctx.storage` bytes have no reference counting, so when
 * two records share one `storageId`, deleting either one deletes the bytes and
 * the other becomes corrupt data — metadata present, content unreadable
 * (reproduced).
 *
 * The lookup uses the `by_storageId` index instead of a table scan. `excludeId`
 * lets `replaceFile` exclude the record being updated.
 */
async function assertStorageIdUnused(
  ctx: { db: { query: (table: "files") => any } },
  storageId: string,
  excludeId?: string,
): Promise<void> {
  const existing = await ctx.db
    .query("files")
    .withIndex("by_storageId", (q: any) => q.eq("storageId", storageId))
    .first();
  if (existing && existing._id !== excludeId) {
    throw new ConvexError({
      code: "STORAGE_ALREADY_LINKED",
      message: "This file content already belongs to another record; upload it again",
    });
  }
}

/**
 * Register an already uploaded file in the `files` table.
 *
 * Only existing `storageId` values are accepted, which prevents a dangling
 * reference from a client-supplied id. `size` / `contentType` come from the
 * storage layer rather than from client-reported values.
 */
export const saveFile = mutation({
  args: {
    storageId: v.string(),
    title: v.string(),
    description: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const title = args.title.trim();
    if (title.length === 0) {
      throw new ConvexError({
        code: "EMPTY_TITLE",
        message: "File title cannot be empty",
      });
    }
    if (title.length > MAX_TITLE_LENGTH) {
      throw new ConvexError({
        code: "TITLE_TOO_LONG",
        message: `File title cannot exceed ${MAX_TITLE_LENGTH} characters`,
      });
    }
    const description = args.description?.trim() ?? "";
    if (description.length > MAX_DESCRIPTION_LENGTH) {
      throw new ConvexError({
        code: "DESCRIPTION_TOO_LONG",
        message: `Description cannot exceed ${MAX_DESCRIPTION_LENGTH} characters`,
      });
    }

    const metadata = await ctx.storage.getMetadata(args.storageId);
    if (!metadata) {
      throw new ConvexError({
        code: "STORAGE_NOT_FOUND",
        message: "File content does not exist; upload it again",
      });
    }
    // The same storageId must not be registered twice; deleting one record would
    // otherwise destroy the other.
    await assertStorageIdUnused(ctx, args.storageId);

    return ctx.db.insert("files", {
      storageId: args.storageId,
      title,
      ...(description ? { description } : {}),
      size: metadata.size,
      ...(metadata.contentType ? { contentType: metadata.contentType } : {}),
      createdAt: Date.now(),
    });
  },
});

/**
 * Update file information (title / description).
 *
 * Only business fields in the `files` table change; the bytes in `ctx.storage`
 * stay untouched. Use `replaceFile` to swap the content.
 */
export const rename = mutation({
  args: {
    id: v.id("files"),
    title: v.string(),
    description: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const file = await ctx.db.get(args.id);
    if (!file) {
      throw new ConvexError({ code: "NOT_FOUND", message: "File not found" });
    }
    const title = args.title.trim();
    if (title.length === 0) {
      throw new ConvexError({
        code: "EMPTY_TITLE",
        message: "File title cannot be empty",
      });
    }
    if (title.length > MAX_TITLE_LENGTH) {
      throw new ConvexError({
        code: "TITLE_TOO_LONG",
        message: `File title cannot exceed ${MAX_TITLE_LENGTH} characters`,
      });
    }
    const description = args.description?.trim() ?? "";
    if (description.length > MAX_DESCRIPTION_LENGTH) {
      throw new ConvexError({
        code: "DESCRIPTION_TOO_LONG",
        message: `Description cannot exceed ${MAX_DESCRIPTION_LENGTH} characters`,
      });
    }

    // Passing `undefined` deletes the field (database.ts's patch drops the key),
    // so clearing the description does not leave an empty string behind.
    await ctx.db.patch(args.id, {
      title,
      description: description || undefined,
    });
    return null;
  },
});

/**
 * Replace the file bytes with freshly uploaded content.
 *
 * Order matters: **first** register the new file, **then** update the document,
 * **finally** delete the old file. Deleting first would leave the document
 * pointing at a nonexistent `storageId` if a later step failed; the current
 * order can only leave an orphan file at worst, which does not corrupt data.
 */
export const replaceFile = mutation({
  args: {
    id: v.id("files"),
    storageId: v.string(),
  },
  handler: async (ctx, args) => {
    const file = await ctx.db.get(args.id);
    if (!file) {
      throw new ConvexError({ code: "NOT_FOUND", message: "File not found" });
    }
    const metadata = await ctx.storage.getMetadata(args.storageId);
    if (!metadata) {
      throw new ConvexError({
        code: "STORAGE_NOT_FOUND",
        message: "File content does not exist; upload it again",
      });
    }
    if (args.storageId === file.storageId) {
      throw new ConvexError({
        code: "SAME_CONTENT",
        message: "The new file is identical to the current file",
      });
    }
    // The new content must not be in use by another record either; deleting the
    // old record would take it down as well.
    await assertStorageIdUnused(ctx, args.storageId, args.id);

    const previousStorageId = file.storageId;
    await ctx.db.patch(args.id, {
      storageId: args.storageId,
      size: metadata.size,
      // contentType can go from present to absent, so undefined tells patch to
      // drop the field.
      contentType: metadata.contentType || undefined,
    });
    // The document now points at the new file, so the old bytes are safe to delete.
    await ctx.storage.delete(previousStorageId);
    return null;
  },
});

/**
 * Delete a file: remove the document first, then the stored bytes.
 *
 * The reasoning mirrors `replaceFile` — deleting the document first guarantees
 * that every file still listed has content; the reverse order could briefly
 * leave the list pointing at deleted bytes.
 */
export const remove = mutation({
  args: { id: v.id("files") },
  handler: async (ctx, args) => {
    const file = await ctx.db.get(args.id);
    if (!file) {
      throw new ConvexError({ code: "NOT_FOUND", message: "File not found" });
    }
    await ctx.db.delete(args.id);
    await ctx.storage.delete(file.storageId);
    return null;
  },
});

/** Clear all files (documents + stored bytes); returns the number deleted. */
export const clear = mutation({
  args: {},
  handler: async (ctx) => {
    const files = await ctx.db.query("files").collect();
    for (const file of files) {
      await ctx.db.delete(file._id);
      await ctx.storage.delete(file.storageId);
    }
    return files.length;
  },
});
