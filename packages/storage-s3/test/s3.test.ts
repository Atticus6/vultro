import { afterEach, describe, expect, test } from "bun:test";
import type { BlobStore } from "@vultro/core";
import { createS3BlobStore } from "../src/index.ts";

/**
 * Tests for `createS3BlobStore`.
 *
 * The adapter uses Bun's native `Bun.S3Client` directly, so these tests replace
 * `globalThis.Bun.S3Client` with an in-memory implementation that records calls
 * and emulates S3 semantics. That verifies:
 *
 * - credentials / bucket / endpoint are forwarded to the native client;
 * - logical keys get the configured prefix;
 * - "object missing" is expressed as `null` (instead of throwing);
 * - delete stays idempotent.
 */

/** In-memory S3: records written objects and client constructor options. */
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
     * Matches native Bun: `S3File.type` is always an empty string (it is a lazy
     * property and never issues a request). The adapter must use `stat()` to get
     * the MIME type, so this fake mimics that faithfully.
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

describe("S3 BlobStore (native Bun S3Client)", () => {
  test("credentials and endpoint are forwarded to the native client", () => {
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

  test("full put / get / head / delete flow", async () => {
    const fake = setup();
    const store = createS3BlobStore(baseOptions);
    const bytes = new TextEncoder().encode("hello s3");

    await store.put("objects/abc", bytes, { contentType: "text/plain" });
    // Writes pass contentType to the native client as `type`.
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

  test("reading a missing object returns null (does not throw)", async () => {
    setup();
    const store = createS3BlobStore(baseOptions);
    // This is the key semantic: StorageService relies on null to fall back to
    // the SQLite copy.
    expect(await store.get("objects/missing")).toBeNull();
    expect(await store.head!("objects/missing")).toBeNull();
  });

  test("the prefix is prepended to logical keys", async () => {
    const fake = setup();
    const store = createS3BlobStore({ ...baseOptions, prefix: "play/" });
    await store.put("objects/x", new TextEncoder().encode("x"));
    // Leading and trailing slashes are normalized away, so `play//objects/x`
    // never appears.
    expect(fake.calls).toContain("write:play/objects/x");
    expect(await store.get("objects/x")).not.toBeNull();
  });

  test("deleting a missing object is idempotent", async () => {
    setup();
    const store = createS3BlobStore(baseOptions);
    await store.delete("objects/never-existed");
  });

  test("no MIME type is invented when contentType is absent", async () => {
    setup();
    const store = createS3BlobStore(baseOptions);
    await store.put("objects/plain", new TextEncoder().encode("x"));
    const got = await store.get("objects/plain");
    // When the native client falls back to application/octet-stream it must not
    // be treated as "has a type".
    expect(got!.contentType).toBeUndefined();
  });

  test("throws clearly when Bun.S3Client is unavailable", () => {
    const original = (globalThis as { Bun?: { S3Client?: unknown } }).Bun?.S3Client;
    (globalThis as { Bun: { S3Client?: unknown } }).Bun.S3Client = undefined;
    try {
      expect(() => createS3BlobStore(baseOptions)).toThrow(/Bun\.S3Client/);
    } finally {
      (globalThis as { Bun: { S3Client?: unknown } }).Bun.S3Client = original;
    }
  });

  test("satisfies the BlobStore interface", () => {
    setup();
    const store: BlobStore = createS3BlobStore(baseOptions);
    expect(store.kind).toBe("s3");
  });
});
