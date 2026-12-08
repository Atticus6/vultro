import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { StorageSql, StorageSqlValue } from "@vultro/core/storage";
import {
  createR2Storage,
  r2Storage,
  type R2BucketLike,
  type R2ObjectBodyLike,
} from "../src/index.ts";

/**
 * R2 backend tests: no real Cloudflare, just an in-memory bucket verifying the
 * `r2Storage()` selector and the `createR2Storage()` factory.
 */
function createFakeBucket() {
  const objects = new Map<string, { bytes: Uint8Array; contentType?: string }>();
  const bucket: R2BucketLike = {
    async put(key, value, options) {
      const bytes =
        value instanceof Uint8Array
          ? value
          : value instanceof ArrayBuffer
            ? new Uint8Array(value)
            : new TextEncoder().encode(String(value));
      objects.set(key, {
        bytes,
        ...(options?.httpMetadata?.contentType
          ? { contentType: options.httpMetadata.contentType }
          : {}),
      });
      return null;
    },
    async get(key): Promise<R2ObjectBodyLike | null> {
      const object = objects.get(key);
      if (!object) return null;
      return {
        arrayBuffer: async () => object.bytes.slice().buffer,
        size: object.bytes.byteLength,
        ...(object.contentType
          ? { httpMetadata: { contentType: object.contentType } }
          : {}),
      };
    },
    async delete(key) {
      objects.delete(key);
    },
    async head(key) {
      const object = objects.get(key);
      if (!object) return null;
      return {
        size: object.bytes.byteLength,
        ...(object.contentType
          ? { httpMetadata: { contentType: object.contentType } }
          : {}),
      };
    },
  };
  return { bucket, objects };
}

function createSql(): { sql: StorageSql; db: Database } {
  const db = new Database(":memory:");
  const sql: StorageSql = {
    exec<T = Record<string, unknown>>(text: string, ...params: StorageSqlValue[]): T[] {
      const head = text.trimStart().slice(0, 10).toLowerCase();
      if (
        head.startsWith("select") ||
        head.startsWith("with") ||
        head.startsWith("pragma")
      ) {
        return db.query(text).all(...params) as T[];
      }
      db.run(text, ...(params as never[]));
      return [];
    },
  };
  return { sql, db };
}

describe("R2 storage backend", () => {
  test("r2Storage returns a serializable selector", () => {
    expect(r2Storage({ prefix: "play" })).toEqual({
      name: "r2",
      runtimes: ["cloudflare", "cloud"],
      module: "@vultro/storage-r2",
      exportName: "createR2Storage",
      options: { prefix: "play" },
      create: expect.any(Function),
    });
  });

  test("createR2Storage reads the binding from context.env and writes the prefix", async () => {
    const { bucket, objects } = createFakeBucket();
    const { sql, db } = createSql();
    try {
      const factory = createR2Storage({ prefix: "play" });
      const storage = factory({ sql, env: { VULTRO_R2: bucket }, namespace: "" });
      const id = await storage.store(new TextEncoder().encode("r2"), {
        contentType: "text/plain",
      });

      expect(objects.has(`play/objects/${id}`)).toBe(true);
      expect(storage.blobstore).toBe("r2");
      expect(new TextDecoder().decode((await storage.get(id))!)).toBe("r2");
    } finally {
      db.close();
    }
  });

  test("falls back to SQLite base64 when the R2 binding is missing", async () => {
    const { sql, db } = createSql();
    try {
      const storage = createR2Storage()({ sql, env: {}, namespace: "" });
      expect(storage.blobstore).toBe(false);
      const id = await storage.store(new TextEncoder().encode("fallback"));
      expect(new TextDecoder().decode((await storage.get(id))!)).toBe("fallback");
    } finally {
      db.close();
    }
  });
});
