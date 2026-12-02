import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  createBunRuntime,
  createLocalBlobStore,
  createS3BlobStore,
} from "../src/index.ts";

/**
 * `createBunRuntime` 的 `blobs` 选项测试。
 *
 * 重点验证两件事：
 * 1. **默认就是 `local`**——不传 `blobs` 时字节写到数据库同级的 `blobs/`，
 *    而不是退回 SQLite base64；
 * 2. `createS3BlobStore` / `createLocalBlobStore` 返回的实例能被直接接受，
 *    应用侧显式构造适配器，runtime 只负责接线。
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

describe("blobs 选项", () => {
  test("默认使用本地磁盘，目录在数据目录下", async () => {
    const dir = tempDir();
    const database = join(dir, "data.sqlite");
    const runtime = await createBunRuntime({ schema, modules, database });
    try {
      // 默认值是 local，不是 false。
      expect(runtime.runtime.storage.blobstore).toBe("local");

      const storageId = await runtime.runtime.storage.store(
        new TextEncoder().encode("default local"),
      );
      // 字节应该落在 `<dir>/blobs/objects/<id>`，而不是只在 SQLite 里。
      const onDisk = join(dir, "blobs", "objects", storageId);
      expect(await Bun.file(onDisk).text()).toBe("default local");
    } finally {
      await runtime.close();
    }
  });

  test('blobs: "none" 退回只存 SQLite', async () => {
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
      // 没有产生 blobs 目录。
      expect(await Bun.file(join(dir, "blobs", "objects", storageId)).exists()).toBe(
        false,
      );
      // 但仍能从 SQLite 副本读出来。
      const bytes = await runtime.runtime.storage.get(storageId);
      expect(new TextDecoder().decode(bytes!)).toBe("sqlite only");
    } finally {
      await runtime.close();
    }
  });

  test("createLocalBlobStore 指定目录", async () => {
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

  test("createS3BlobStore 返回的适配器可用", async () => {
    const dir = tempDir();
    // 适配器走 Bun 原生 `Bun.S3Client`，所以要替换这个构造函数而不是 fetch。
    const written: string[] = [];
    const originalS3 = (globalThis as { Bun?: { S3Client?: unknown } }).Bun?.S3Client;
    class FakeS3Client {
      async write(path: string): Promise<number> {
        written.push(path);
        return 1;
      }
      file(path: string) {
        return {
          async exists() {
            return true;
          },
          async arrayBuffer() {
            return new TextEncoder().encode("to s3").buffer;
          },
          type: "",
        };
      }
      async delete(): Promise<void> {}
      async stat() {
        return { size: 5, type: "text/plain" };
      }
      async exists() {
        return true;
      }
    }
    (globalThis as { Bun: { S3Client?: unknown } }).Bun.S3Client = FakeS3Client;

    const runtime = await createBunRuntime({
      schema,
      modules,
      dataDir: dir,
      blobs: createS3BlobStore({
        bucket: "test-bucket",
        region: "us-east-1",
        accessKeyId: "AKIATEST",
        secretAccessKey: "secret",
        endpoint: "https://s3.example.com",
        prefix: "app",
      }),
    });
    try {
      // 适配器类型应该是 s3，而不是默认的 local。
      expect(runtime.runtime.storage.blobstore).toBe("s3");

      const storageId = await runtime.runtime.storage.store(
        new TextEncoder().encode("to s3"),
      );
      // prefix 生效，且没有误判成本地磁盘。
      expect(written).toEqual([`app/objects/${storageId}`]);
    } finally {
      (globalThis as { Bun: { S3Client?: unknown } }).Bun.S3Client = originalS3;
      await runtime.close();
    }
  });

  test("传 dataDir 时 SQLite 与 blobs 都在同一目录", async () => {
    const dir = tempDir();
    const runtime = await createBunRuntime({ schema, modules, dataDir: dir });
    try {
      const storageId = await runtime.runtime.storage.store(
        new TextEncoder().encode("both in dataDir"),
      );
      // 数据库在 <dir>/data.sqlite
      expect(await Bun.file(join(dir, "data.sqlite")).exists()).toBe(true);
      // 字节在 <dir>/blobs/objects/<id>
      expect(await Bun.file(join(dir, "blobs", "objects", storageId)).text()).toBe(
        "both in dataDir",
      );
    } finally {
      await runtime.close();
    }
  });

  test("database 传目录时也按数据目录处理", async () => {
    const dir = tempDir();
    // 传目录（没有 .sqlite 后缀）：数据库自动叫 data.sqlite。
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

  test("dataDir 与 database 文件路径不能同时传", async () => {
    const dir = tempDir();
    await expect(
      createBunRuntime({
        schema,
        modules,
        dataDir: dir,
        database: join(dir, "other.sqlite"),
      }),
    ).rejects.toThrow(/只能选一个/);
  });

  test("直接传 BlobStore 实例仍然有效", async () => {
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
