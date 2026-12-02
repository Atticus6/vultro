import { afterEach, describe, expect, test } from "bun:test";
import type { BlobStore } from "@vultro/core";
import { createS3BlobStore } from "../src/s3-blob-store.ts";

/**
 * `createS3BlobStore` 的测试。
 *
 * 适配器直接使用 Bun 原生的 `Bun.S3Client`，所以这里替换掉
 * `globalThis.Bun.S3Client`，用一个内存实现记录调用并模拟 S3 语义。
 * 这样能验证：
 *
 * - 凭据 / bucket / endpoint 是否正确传给了原生客户端；
 * - 逻辑 key 是否加上了配置的前缀；
 * - 「对象不存在」是否被正确表达成 `null`（而不是抛错）；
 * - 删除的幂等语义。
 */

/** 内存版 S3：记录写入的对象和客户端构造参数。 */
function installFakeS3Client() {
  const objects = new Map<string, { bytes: Uint8Array; type?: string }>();
  const constructorOptions: Array<Record<string, unknown>> = [];
  const calls: string[] = [];

  class FakeS3File {
    constructor(private readonly path: string) {}
    async arrayBuffer(): Promise<ArrayBuffer> {
      const object = objects.get(this.path);
      if (!object) throw new Error(`NoSuchKey: ${this.path}`);
      return object.bytes.buffer.slice(
        object.bytes.byteOffset,
        object.bytes.byteOffset + object.bytes.byteLength,
      ) as ArrayBuffer;
    }
    async text(): Promise<string> {
      return new TextDecoder().decode(new Uint8Array(await this.arrayBuffer()));
    }
    /**
     * 与 Bun 原生一致：`S3File.type` 永远是空字符串（惰性属性，不发请求）。
     * 适配器必须用 `stat()` 拿 MIME 类型，这个 fake 也要如实模拟。
     */
    get type(): string {
      return "";
    }
    async exists(): Promise<boolean> {
      return objects.has(this.path);
    }
    async delete(): Promise<void> {
      objects.delete(this.path);
    }
  }

  class FakeS3Client {
    constructor(options: Record<string, unknown> = {}) {
      constructorOptions.push(options);
    }
    async write(
      path: string,
      data: Uint8Array | ArrayBuffer | string | Blob,
      options: Record<string, unknown> = {},
    ): Promise<number> {
      calls.push(`write:${path}`);
      const bytes =
        data instanceof Uint8Array
          ? data
          : data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : typeof data === "string"
              ? new TextEncoder().encode(data)
              : new Uint8Array(await data.arrayBuffer());
      objects.set(path, { bytes, type: options.type as string | undefined });
      return bytes.byteLength;
    }
    file(path: string): FakeS3File {
      return new FakeS3File(path);
    }
    async delete(path: string): Promise<void> {
      calls.push(`delete:${path}`);
      objects.delete(path);
    }
    async stat(path: string) {
      const object = objects.get(path);
      if (!object) throw new Error(`NoSuchKey: ${path}`);
      return { size: object.bytes.byteLength, type: object.type };
    }
    async exists(path: string): Promise<boolean> {
      return objects.has(path);
    }
  }

  const original = (globalThis as { Bun?: { S3Client?: unknown } }).Bun?.S3Client;
  (globalThis as { Bun: { S3Client?: unknown } }).Bun.S3Client = FakeS3Client;
  return {
    objects,
    constructorOptions,
    calls,
    restore() {
      (globalThis as { Bun: { S3Client?: unknown } }).Bun.S3Client = original;
    },
  };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function setup() {
  const fake = installFakeS3Client();
  cleanups.push(() => fake.restore());
  return fake;
}

const baseOptions = {
  bucket: "my-bucket",
  region: "us-east-1",
  accessKeyId: "AKIATEST",
  secretAccessKey: "secret",
};

describe("S3 BlobStore（Bun 原生 S3Client）", () => {
  test("凭据与 endpoint 会传给原生客户端", () => {
    const fake = setup();
    createS3BlobStore({
      ...baseOptions,
      endpoint: "http://127.0.0.1:9000",
      sessionToken: "temp",
    });
    expect(fake.constructorOptions).toHaveLength(1);
    expect(fake.constructorOptions[0]).toMatchObject({
      bucket: "my-bucket",
      region: "us-east-1",
      accessKeyId: "AKIATEST",
      secretAccessKey: "secret",
      endpoint: "http://127.0.0.1:9000",
      sessionToken: "temp",
    });
  });

  test("put / get / head / delete 完整流程", async () => {
    const fake = setup();
    const store = createS3BlobStore(baseOptions);
    const bytes = new TextEncoder().encode("hello s3");

    await store.put("objects/abc", bytes, { contentType: "text/plain" });
    // 写入时把 contentType 作为 `type` 传给原生客户端。
    expect(fake.calls).toContain("write:objects/abc");
    expect(fake.objects.get("objects/abc")?.type).toBe("text/plain");

    const got = await store.get("objects/abc");
    expect(new TextDecoder().decode(got!.bytes)).toBe("hello s3");
    expect(got!.contentType).toBe("text/plain");

    const head = await store.head!("objects/abc");
    expect(head).toEqual({ size: 8, contentType: "text/plain" });

    await store.delete("objects/abc");
    expect(fake.objects.has("objects/abc")).toBe(false);
  });

  test("读取不存在的对象返回 null（不抛错）", async () => {
    setup();
    const store = createS3BlobStore(baseOptions);
    // 这是关键语义：StorageService 依赖 null 回退到 SQLite 副本。
    expect(await store.get("objects/missing")).toBeNull();
    expect(await store.head!("objects/missing")).toBeNull();
  });

  test("prefix 会加在逻辑 key 前面", async () => {
    const fake = setup();
    const store = createS3BlobStore({ ...baseOptions, prefix: "play/" });
    await store.put("objects/x", new TextEncoder().encode("x"));
    // 首尾斜杠会被规范化掉，不会出现 `play//objects/x`。
    expect(fake.calls).toContain("write:play/objects/x");
    expect(await store.get("objects/x")).not.toBeNull();
  });

  test("删除不存在的对象是幂等的", async () => {
    setup();
    const store = createS3BlobStore(baseOptions);
    await store.delete("objects/never-existed");
  });

  test("没有 contentType 时不臆造 MIME 类型", async () => {
    setup();
    const store = createS3BlobStore(baseOptions);
    await store.put("objects/plain", new TextEncoder().encode("x"));
    const got = await store.get("objects/plain");
    // 原生客户端回退成 application/octet-stream 时，不应把它当成「有类型」。
    expect(got!.contentType).toBeUndefined();
  });

  test("Bun.S3Client 不可用时明确报错", () => {
    const original = (globalThis as { Bun?: { S3Client?: unknown } }).Bun?.S3Client;
    (globalThis as { Bun: { S3Client?: unknown } }).Bun.S3Client = undefined;
    try {
      expect(() => createS3BlobStore(baseOptions)).toThrow(/Bun\.S3Client/);
    } finally {
      (globalThis as { Bun: { S3Client?: unknown } }).Bun.S3Client = original;
    }
  });

  test("满足 BlobStore 接口", () => {
    setup();
    const store: BlobStore = createS3BlobStore(baseOptions);
    expect(store.kind).toBe("s3");
  });
});
