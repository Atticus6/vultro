import { describe, expect, test } from "bun:test";
import { createTestBackend } from "@vultro/test";
import type { Doc, Id } from "../convex/_generated/dataModel";
import * as files from "../convex/files";
import schema from "../convex/schema";

/**
 * Tests for the file management business functions.
 *
 * `ctx.storage` also works in `@vultro/test`'s in-memory backend (it shares one
 * `bun:sqlite` instance with document storage), so the full upload -> register ->
 * replace -> delete flow runs here without starting a server.
 */
function createBackend() {
  return createTestBackend({
    modules: {
      "files.ts": files,
      "schema.ts": schema,
    },
  });
}

/**
 * Write file bytes directly and return the storageId.
 *
 * The production flow is "mutation returns an upload URL -> HTTP POST the bytes
 * -> call another mutation to register them", where the middle step goes through
 * the `/_storage/upload` route. Tests have no HTTP layer, so `t.run` calls
 * `ctx.storage.store` to produce a storageId equivalently.
 */
async function storeBytes(
  t: ReturnType<typeof createBackend>,
  content: string,
  contentType = "text/plain",
): Promise<string> {
  return t.run((ctx: any) =>
    ctx.storage.store(new Blob([content], { type: contentType })),
  );
}

describe("files business functions", () => {
  test("upload -> register -> list -> read", async () => {
    const t = createBackend();
    try {
      const storageId = await storeBytes(t, "hello file");
      expect(storageId.length).toBeGreaterThan(0);

      const id = await t.mutation<Id<"files">>("files:saveFile", {
        storageId,
        title: "  example file  ",
        description: "  description text  ",
      });

      const list = await t.query<(Doc<"files"> & { url: string | null })[]>("files:list");
      expect(list).toHaveLength(1);
      const file = list[0]!;
      expect(file._id).toBe(id);
      // Title and description are both trimmed.
      expect(file.title).toBe("example file");
      expect(file.description).toBe("description text");
      // size / contentType come from the storage layer, not from the client.
      expect(file.size).toBe(10);
      // Blob type is normalized to `text/plain;charset=utf-8`; only the prefix is checked.
      expect(file.contentType).toStartWith("text/plain");
      // The list must carry a directly usable download URL.
      expect(file.url).toBe(`/_storage/file/${storageId}`);

      const single = await t.query<{ title: string; url: string | null } | null>(
        "files:get",
        { id },
      );
      expect(single?.title).toBe("example file");
      expect(single?.url).toBe(`/_storage/file/${storageId}`);
    } finally {
      await t.close();
    }
  });

  test("saveFile rejects empty titles, over-long titles, and missing storageIds", async () => {
    const t = createBackend();
    try {
      const storageId = await storeBytes(t, "x");

      await expect(
        t.mutation("files:saveFile", { storageId, title: "   " }),
      ).rejects.toThrow(/cannot be empty/);
      await expect(
        t.mutation("files:saveFile", { storageId, title: "a".repeat(201) }),
      ).rejects.toThrow(/200/);
      await expect(
        t.mutation("files:saveFile", {
          storageId,
          title: "ok",
          description: "d".repeat(2001),
        }),
      ).rejects.toThrow(/2000/);
      await expect(
        t.mutation("files:saveFile", { storageId: "does-not-exist", title: "ok" }),
      ).rejects.toThrow(/not found|does not exist/);

      expect(await t.query("files:list")).toHaveLength(0);
    } finally {
      await t.close();
    }
  });

  test("saveFile omits the description field when no description is passed", async () => {
    const t = createBackend();
    try {
      const storageId = await storeBytes(t, "x");
      const id = await t.mutation<Id<"files">>("files:saveFile", {
        storageId,
        title: "no description",
      });
      const file = await t.query<Doc<"files"> | null>("files:get", { id });
      // Key point: the field is absent, not an empty string.
      expect("description" in (file ?? {})).toBe(false);
    } finally {
      await t.close();
    }
  });

  test("rename updates title and description, and clearing the description drops the field", async () => {
    const t = createBackend();
    try {
      const storageId = await storeBytes(t, "x");
      const id = await t.mutation<Id<"files">>("files:saveFile", {
        storageId,
        title: "old title",
        description: "old description",
      });

      await t.mutation("files:rename", {
        id,
        title: "  new title  ",
        description: "new description",
      });
      let file = await t.query<Doc<"files">>("files:get", { id });
      expect(file?.title).toBe("new title");
      expect(file?.description).toBe("new description");

      // No description -> the field is removed (not an empty string).
      await t.mutation("files:rename", { id, title: "title only" });
      file = await t.query<Doc<"files">>("files:get", { id });
      expect(file?.title).toBe("title only");
      expect("description" in (file ?? {})).toBe(false);

      // Validation applies here too.
      await expect(t.mutation("files:rename", { id, title: "  " })).rejects.toThrow(
        /cannot be empty/,
      );
    } finally {
      await t.close();
    }
  });

  test("rename / remove fail for missing ids", async () => {
    const t = createBackend();
    try {
      const storageId = await storeBytes(t, "x");
      const id = await t.mutation<Id<"files">>("files:saveFile", {
        storageId,
        title: "temporary",
      });
      // Delete first, then use the same id.
      await t.mutation("files:remove", { id });

      await expect(t.mutation("files:rename", { id, title: "x" })).rejects.toThrow(
        /not found/,
      );
      await expect(t.mutation("files:remove", { id })).rejects.toThrow(/not found/);
    } finally {
      await t.close();
    }
  });

  test("replaceFile swaps content and deletes the old bytes", async () => {
    const t = createBackend();
    try {
      const oldStorageId = await storeBytes(t, "old content");
      const id = await t.mutation<Id<"files">>("files:saveFile", {
        storageId: oldStorageId,
        title: "file to replace",
      });

      const newStorageId = await storeBytes(t, "new content!", "application/json");
      await t.mutation("files:replaceFile", { id, storageId: newStorageId });

      const file = await t.query<Doc<"files"> & { url: string | null }>("files:get", {
        id,
      });
      expect(file?.storageId).toBe(newStorageId);
      expect(file?.size).toBe("new content!".length);
      expect(file?.contentType).toStartWith("application/json");
      expect(file?.url).toBe(`/_storage/file/${newStorageId}`);

      // The old bytes must be gone; otherwise long-running use accumulates orphans.
      const oldMetadata = await t.run((ctx: any) =>
        ctx.storage.getMetadata(oldStorageId),
      );
      expect(oldMetadata).toBeNull();
      // The new bytes are still there.
      const newMetadata = await t.run((ctx: any) =>
        ctx.storage.getMetadata(newStorageId),
      );
      expect(newMetadata).not.toBeNull();
    } finally {
      await t.close();
    }
  });

  test("replaceFile rejects missing files, missing bytes, and identical content", async () => {
    const t = createBackend();
    try {
      const storageId = await storeBytes(t, "x");
      const id = await t.mutation<Id<"files">>("files:saveFile", {
        storageId,
        title: "file",
      });
      const otherStorageId = await storeBytes(t, "y");

      await expect(
        t.mutation("files:replaceFile", { id, storageId: "missing" }),
      ).rejects.toThrow(/not found|does not exist/);
      // Swapping to the same storageId is meaningless and is rejected explicitly.
      await expect(t.mutation("files:replaceFile", { id, storageId })).rejects.toThrow(
        /identical/,
      );

      await t.mutation("files:remove", { id });
      await expect(
        t.mutation("files:replaceFile", { id, storageId: otherStorageId }),
      ).rejects.toThrow(/not found/);
    } finally {
      await t.close();
    }
  });

  test("remove deletes both the document and the stored bytes", async () => {
    const t = createBackend();
    try {
      const storageId = await storeBytes(t, "to be removed");
      const id = await t.mutation<Id<"files">>("files:saveFile", {
        storageId,
        title: "to delete",
      });

      await t.mutation("files:remove", { id });

      expect(await t.query("files:list")).toHaveLength(0);
      expect(await t.query("files:get", { id })).toBeNull();
      const metadata = await t.run((ctx: any) => ctx.storage.getMetadata(storageId));
      expect(metadata).toBeNull();
    } finally {
      await t.close();
    }
  });

  test("clear removes every file and returns the count", async () => {
    const t = createBackend();
    try {
      const ids: string[] = [];
      for (const title of ["a", "b", "c"]) {
        const storageId = await storeBytes(t, title);
        ids.push(storageId);
        await t.mutation("files:saveFile", { storageId, title });
      }
      expect(await t.query("files:list")).toHaveLength(3);

      const removed = await t.mutation<number>("files:clear");
      expect(removed).toBe(3);
      expect(await t.query("files:list")).toHaveLength(0);

      // All bytes must be gone too.
      for (const storageId of ids) {
        const metadata = await t.run((ctx: any) => ctx.storage.getMetadata(storageId));
        expect(metadata).toBeNull();
      }

      // Clearing an empty table again returns 0.
      expect(await t.mutation<number>("files:clear")).toBe(0);
    } finally {
      await t.close();
    }
  });

  test("generateUploadUrl returns a one-time URL with a token", async () => {
    const t = createBackend();
    try {
      const url = await t.mutation<string>("files:generateUploadUrl");
      expect(url).toStartWith("/_storage/upload?token=");
      // The token differs every time so it cannot be reused.
      const second = await t.mutation<string>("files:generateUploadUrl");
      expect(second).not.toBe(url);
    } finally {
      await t.close();
    }
  });

  /**
   * Regression: one storageId must not be referenced by two records.
   *
   * `ctx.storage` bytes have no reference counting, so sharing a storageId means
   * deleting either record deletes the bytes and the other becomes corrupt data —
   * metadata present, content unreadable.
   */
  test("saveFile / replaceFile reject an already referenced storageId", async () => {
    const t = createBackend();
    try {
      const storageId = await storeBytes(t, "shared");
      await t.mutation("files:saveFile", { storageId, title: "A" });

      // Registering the same storageId again must fail.
      await expect(
        t.mutation("files:saveFile", { storageId, title: "B" }),
      ).rejects.toThrow(/already belongs to another record/);

      // replaceFile also cannot take over content another record is using.
      const otherId = await t.mutation<Id<"files">>("files:saveFile", {
        storageId: await storeBytes(t, "other"),
        title: "C",
      });
      await expect(
        t.mutation("files:replaceFile", { id: otherId, storageId }),
      ).rejects.toThrow(/already belongs to another record/);

      expect(await t.query("files:list")).toHaveLength(2);
    } finally {
      await t.close();
    }
  });

  /**
   * Regression: files beyond one page must still all be reachable.
   *
   * The previous implementation used `take(200)`, leaving files past the 201st
   * unreachable. With pagination, `continueCursor` can walk to the end.
   */
  test("paginated can reach every file", async () => {
    const t = createBackend();
    try {
      // Create 5 records, 2 per page.
      for (const title of ["a", "b", "c", "d", "e"]) {
        const storageId = await storeBytes(t, title);
        await t.mutation("files:saveFile", { storageId, title });
      }

      const seen: string[] = [];
      let cursor: string | null = null;
      // Declare the page result type separately instead of inlining the object
      // literal in the generic parameter: Bun's type checker reports TS7022
      // (result implicitly any) for "inline generic + cursor referenced back
      // inside the loop"; a named type infers correctly.
      type FilesPage = {
        page: Array<{ title: string }>;
        isDone: boolean;
        continueCursor: string;
      };
      for (let guard = 0; guard < 10; guard += 1) {
        const result: FilesPage = await t.query<FilesPage>("files:paginated", {
          paginationOpts: { cursor, numItems: 2 },
        });
        seen.push(...result.page.map((f) => f.title));
        if (result.isDone) break;
        cursor = result.continueCursor;
      }
      // All 5 must be reachable, with no duplicates.
      expect(seen).toHaveLength(5);
      expect(new Set(seen).size).toBe(5);
    } finally {
      await t.close();
    }
  });

  test("every paginated page carries download URLs", async () => {
    const t = createBackend();
    try {
      const storageId = await storeBytes(t, "x");
      await t.mutation("files:saveFile", { storageId, title: "with url" });
      const result = await t.query<{
        page: Array<{ url: string | null }>;
      }>("files:paginated", { paginationOpts: { cursor: null, numItems: 10 } });
      expect(result.page[0]!.url).toBe(`/_storage/file/${storageId}`);
    } finally {
      await t.close();
    }
  });

  test("argument validation: malformed ids are rejected", async () => {
    const t = createBackend();
    try {
      await expect(t.mutation("files:remove", { id: "not-a-convex-id" })).rejects.toThrow(
        /invalid document ID/i,
      );
    } finally {
      await t.close();
    }
  });
});
