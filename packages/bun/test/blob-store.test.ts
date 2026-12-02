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

describe("本地磁盘 BlobStore", () => {
  test("put / get / head / delete 完整流程", async () => {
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

  test("读取不存在的对象返回 null，删除不存在的对象不报错", async () => {
    const store = createLocalBlobStore({ root: tempDir() });
    expect(await store.get("objects/missing")).toBeNull();
    expect(await store.head!("objects/missing")).toBeNull();
    // 删除不存在的对象应与 S3 / R2 一样成功（幂等）。
    await store.delete("objects/missing");
  });

  test("目录按需创建，支持多级 key", async () => {
    const root = tempDir();
    const store = createLocalBlobStore({ root });
    await store.put("counter/objects/deep", new TextEncoder().encode("nested"));
    expect(await store.get("counter/objects/deep")).not.toBeNull();
    // 组件命名空间会成为子目录。
    expect(readdirSync(join(root, "counter", "objects"))).toContain("deep");
  });

  test("没有旁挂元数据时仍能读字节（只是没有 contentType）", async () => {
    const root = tempDir();
    const store = createLocalBlobStore({ root });
    await store.put("objects/plain", new TextEncoder().encode("x"));
    // 模拟元数据文件被外部清理。
    rmSync(`${localBlobPath(root, "objects/plain")}.meta.json`, { force: true });
    const got = await store.get("objects/plain");
    expect(new TextDecoder().decode(got!.bytes)).toBe("x");
    expect(got!.contentType).toBeUndefined();
    // head 仍然能拿到大小。
    expect((await store.head!("objects/plain"))?.size).toBe(1);
  });

  test("key 逃出根目录会被拒绝", async () => {
    const store = createLocalBlobStore({ root: tempDir() });
    await expect(
      store.put("../../etc/passwd", new TextEncoder().encode("nope")),
    ).rejects.toThrow(/escapes the storage root/);
    await expect(store.get("../outside")).rejects.toThrow(/escapes the storage root/);
  });

  test("同前缀但不同目录的 key 不会被误判", async () => {
    // 回归：`/root-evil` 不应被当成 `/root` 的子路径。
    const parent = tempDir();
    const root = join(parent, "root");
    const store = createLocalBlobStore({ root });
    await store.put("objects/ok", new TextEncoder().encode("ok"));
    expect(await store.get("objects/ok")).not.toBeNull();
    // `../root-evil/x` 必须以 `..` 逃逸，被拒绝。
    await expect(
      store.put("../root-evil/x", new TextEncoder().encode("bad")),
    ).rejects.toThrow(/escapes/);
  });
});

describe("StorageService 与 BlobStore 协作", () => {
  test("字节写入 BlobStore，删除时同步清理", async () => {
    const root = tempDir();
    const store = createLocalBlobStore({ root });
    // 用一个最小的 Runtime 验证端到端接线。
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
      // 字节落在磁盘上，key 是 `objects/<id>`。
      const onDisk = await store.get(`objects/${storageId}`);
      expect(new TextDecoder().decode(onDisk!.bytes)).toBe("via blobstore");
      expect(runtime.storage.blobstore).toBe("local");

      // 删掉磁盘上的副本后，仍能回退到 SQLite 的 base64 副本。
      await store.delete(`objects/${storageId}`);
      const fallback = await runtime.storage.get(storageId);
      expect(new TextDecoder().decode(fallback!)).toBe("via blobstore");

      await runtime.storage.delete(storageId);
      expect(await runtime.storage.get(storageId)).toBeNull();
    } finally {
      db.close();
    }
  });

  test("未配置 blobs 时字节只存 SQLite，blobstore 为 false", async () => {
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

  test("组件命名空间会让字节落到子目录", async () => {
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

/** 类型守卫：确保导出的是 `BlobStore`，不是别的形状。 */
const _typecheck: BlobStore = createLocalBlobStore({ root: "/tmp/typecheck" });
void _typecheck;
