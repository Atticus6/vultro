import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { createBunRuntime } from "../src/index.ts";
import { createLocalBlobStore } from "@vultro/storage-local";

/**
 * Tests for the `blobs` option of `createBunRuntime`.
 *
 * Two things matter most:
 * 1. **the default is `local`** — without `blobs` the bytes go to the `blobs/` directory
 *    next to the database instead of falling back to SQLite base64;
 * 2. an instance returned by `createLocalBlobStore` is accepted directly: the application
 *    constructs the adapter explicitly and the runtime only wires it up.
 */

const schema = defineSchema({
  notes: defineTable({ text: v.string() }),
});
const modules = {};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "vultro-blobopt-"));
  dirs.push(dir);
  return dir;
}

describe("blobs option", () => {
  test("local disk is the default, located under the data directory", async () => {
    const dir = tempDir();
    const database = join(dir, "data.sqlite");
    const runtime = await createBunRuntime({ schema, modules, database });
    try {
      // The default is local, not false.
      expect(runtime.runtime.storage.blobstore).toBe("local");

      const storageId = await runtime.runtime.storage.store(
        new TextEncoder().encode("default local"),
      );
      // The bytes must land in `<dir>/blobs/objects/<id>`, not only in SQLite.
      const onDisk = join(dir, "blobs", "objects", storageId);
      expect(await Bun.file(onDisk).text()).toBe("default local");
    } finally {
      await runtime.close();
    }
  });

  test('blobs: "none" falls back to SQLite only', async () => {
    const dir = tempDir();
    const runtime = await createBunRuntime({
      schema,
      modules,
      dataDir: dir,
      blobs: "none",
    });
    try {
      expect(runtime.runtime.storage.blobstore).toBe(false);
      const storageId = await runtime.runtime.storage.store(
        new TextEncoder().encode("sqlite only"),
      );
      // No blobs directory is created.
      expect(await Bun.file(join(dir, "blobs", "objects", storageId)).exists()).toBe(
        false,
      );
      // It is still readable from the SQLite copy.
      const bytes = await runtime.runtime.storage.get(storageId);
      expect(new TextDecoder().decode(bytes!)).toBe("sqlite only");
    } finally {
      await runtime.close();
    }
  });

  test("createLocalBlobStore with a custom directory", async () => {
    const dir = tempDir();
    const custom = join(dir, "custom-blobs");
    const runtime = await createBunRuntime({
      schema,
      modules,
      dataDir: dir,
      blobs: createLocalBlobStore({ root: custom }),
    });
    try {
      expect(runtime.runtime.storage.blobstore).toBe("local");
      const storageId = await runtime.runtime.storage.store(
        new TextEncoder().encode("custom root"),
      );
      expect(await Bun.file(join(custom, "objects", storageId)).text()).toBe(
        "custom root",
      );
    } finally {
      await runtime.close();
    }
  });

  test("with dataDir, SQLite and blobs share the same directory", async () => {
    const dir = tempDir();
    const runtime = await createBunRuntime({ schema, modules, dataDir: dir });
    try {
      const storageId = await runtime.runtime.storage.store(
        new TextEncoder().encode("both in dataDir"),
      );
      // The database is at <dir>/data.sqlite
      expect(await Bun.file(join(dir, "data.sqlite")).exists()).toBe(true);
      // The bytes are at <dir>/blobs/objects/<id>
      expect(await Bun.file(join(dir, "blobs", "objects", storageId)).text()).toBe(
        "both in dataDir",
      );
    } finally {
      await runtime.close();
    }
  });

  test("a directory passed as database is treated as a data directory", async () => {
    const dir = tempDir();
    // Passing a directory (no .sqlite suffix): the database is named data.sqlite automatically.
    const runtime = await createBunRuntime({ schema, modules, database: dir });
    try {
      const storageId = await runtime.runtime.storage.store(
        new TextEncoder().encode("dir as database"),
      );
      expect(await Bun.file(join(dir, "data.sqlite")).exists()).toBe(true);
      expect(await Bun.file(join(dir, "blobs", "objects", storageId)).text()).toBe(
        "dir as database",
      );
    } finally {
      await runtime.close();
    }
  });

  test("dataDir and a database file path cannot be combined", async () => {
    const dir = tempDir();
    await expect(
      createBunRuntime({
        schema,
        modules,
        dataDir: dir,
        database: join(dir, "other.sqlite"),
      }),
    ).rejects.toThrow(/pick only one/);
  });

  test("passing a BlobStore instance directly still works", async () => {
    const dir = tempDir();
    const custom = join(dir, "instance-blobs");
    const store = createLocalBlobStore({ root: custom });
    const runtime = await createBunRuntime({
      schema,
      modules,
      dataDir: dir,
      blobs: store,
    });
    try {
      expect(runtime.runtime.storage.blobstore).toBe("local");
      const storageId = await runtime.runtime.storage.store(
        new TextEncoder().encode("instance"),
      );
      expect(await Bun.file(join(custom, "objects", storageId)).text()).toBe("instance");
    } finally {
      await runtime.close();
    }
  });
});
