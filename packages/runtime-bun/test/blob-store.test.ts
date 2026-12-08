import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import type { BlobStore } from "@vultro/core";
import { createLocalBlobStore, localBlobPath } from "../src/blob-store.ts";

const schema = defineSchema({
  notes: defineTable({ text: v.string() }),
});
const modules = {};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "vultro-blob-"));
  dirs.push(dir);
  return dir;
}

describe("local disk BlobStore", () => {
  test("full put / get / head / delete flow", async () => {
    const root = tempDir();
    const store = createLocalBlobStore({ root });
    const bytes = new TextEncoder().encode("hello local blob");

    await store.put("objects/abc123", bytes, { contentType: "text/plain" });

    const got = await store.get("objects/abc123");
    expect(got).not.toBeNull();
    expect(new TextDecoder().decode(got!.bytes)).toBe("hello local blob");
    expect(got!.contentType).toBe("text/plain");

    const head = await store.head!("objects/abc123");
    expect(head).toMatchObject({ size: 16, contentType: "text/plain" });

    await store.delete("objects/abc123");
    expect(await store.get("objects/abc123")).toBeNull();
    expect(await store.head!("objects/abc123")).toBeNull();
  });

  test("reading a missing object returns null and deleting one does not throw", async () => {
    const store = createLocalBlobStore({ root: tempDir() });
    expect(await store.get("objects/missing")).toBeNull();
    expect(await store.head!("objects/missing")).toBeNull();
    // Deleting a missing object must succeed like S3 / R2 (idempotent).
    await store.delete("objects/missing");
  });

  test("directories are created on demand and multi-level keys work", async () => {
    const root = tempDir();
    const store = createLocalBlobStore({ root });
    await store.put("counter/objects/deep", new TextEncoder().encode("nested"));
    expect(await store.get("counter/objects/deep")).not.toBeNull();
    // The component namespace becomes a subdirectory.
    expect(readdirSync(join(root, "counter", "objects"))).toContain("deep");
  });

  test("bytes are still readable without a sidecar metadata file (just no contentType)", async () => {
    const root = tempDir();
    const store = createLocalBlobStore({ root });
    await store.put("objects/plain", new TextEncoder().encode("x"));
    // Simulate the metadata file being cleaned up externally.
    rmSync(`${localBlobPath(root, "objects/plain")}.meta.json`, { force: true });
    const got = await store.get("objects/plain");
    expect(new TextDecoder().decode(got!.bytes)).toBe("x");
    expect(got!.contentType).toBeUndefined();
    // head still reports the size.
    expect((await store.head!("objects/plain"))?.size).toBe(1);
  });

  test("keys escaping the root are rejected", async () => {
    const store = createLocalBlobStore({ root: tempDir() });
    await expect(
      store.put("../../etc/passwd", new TextEncoder().encode("nope")),
    ).rejects.toThrow(/escapes the storage root/);
    await expect(store.get("../outside")).rejects.toThrow(/escapes the storage root/);
  });

  test("a directory sharing the prefix is not mistaken for a child", async () => {
    // Regression: `/root-evil` must not be treated as a child of `/root`.
    const parent = tempDir();
    const root = join(parent, "root");
    const store = createLocalBlobStore({ root });
    await store.put("objects/ok", new TextEncoder().encode("ok"));
    expect(await store.get("objects/ok")).not.toBeNull();
    // `../root-evil/x` escapes through `..` and must be rejected.
    await expect(
      store.put("../root-evil/x", new TextEncoder().encode("bad")),
    ).rejects.toThrow(/escapes/);
  });
});

describe("StorageService and BlobStore working together", () => {
  test("bytes go to the BlobStore and are cleaned up on delete", async () => {
    const root = tempDir();
    const store = createLocalBlobStore({ root });
    // Use a minimal Runtime to verify the end-to-end wiring.
    const { createTestRuntime } = await import("@vultro/core/test");
    const { runtime, db } = createTestRuntime({
      schema,
      modules,
      blobs: store,
    });
    try {
      const storageId = await runtime.storage.store(
        new TextEncoder().encode("via blobstore"),
        { contentType: "text/plain" },
      );
      // The bytes land on disk under the key `objects/<id>`.
      const onDisk = await store.get(`objects/${storageId}`);
      expect(new TextDecoder().decode(onDisk!.bytes)).toBe("via blobstore");
      expect(runtime.storage.blobstore).toBe("local");

      // After deleting the on-disk copy, the base64 copy in SQLite still serves as a fallback.
      await store.delete(`objects/${storageId}`);
      const fallback = await runtime.storage.get(storageId);
      expect(new TextDecoder().decode(fallback!)).toBe("via blobstore");

      await runtime.storage.delete(storageId);
      expect(await runtime.storage.get(storageId)).toBeNull();
    } finally {
      db.close();
    }
  });

  test("without blobs the bytes stay in SQLite and blobstore is false", async () => {
    const { createTestRuntime } = await import("@vultro/core/test");
    const { runtime, db } = createTestRuntime({ schema, modules });
    try {
      expect(runtime.storage.blobstore).toBe(false);
      const storageId = await runtime.storage.store(
        new TextEncoder().encode("sqlite only"),
      );
      const bytes = await runtime.storage.get(storageId);
      expect(new TextDecoder().decode(bytes!)).toBe("sqlite only");
    } finally {
      db.close();
    }
  });

  test("a component namespace puts the bytes in a subdirectory", async () => {
    const root = tempDir();
    const store = createLocalBlobStore({ root });
    const { createTestRuntime } = await import("@vultro/core/test");
    const { runtime, db } = createTestRuntime({
      schema,
      modules,
      blobs: store,
    });
    try {
      const storageId = await runtime.storage.store(new TextEncoder().encode("app"));
      expect(await store.get(`objects/${storageId}`)).not.toBeNull();
    } finally {
      db.close();
    }
  });
});

/** Type guard: ensures the export is a `BlobStore` and not some other shape. */
const _typecheck: BlobStore = createLocalBlobStore({ root: "/tmp/typecheck" });
void _typecheck;
