import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  createStorageFactory,
  StorageService,
  type StorageSql,
  type StorageSqlValue,
} from "../src/storage/index.ts";

/**
 * Unit tests for `@vultro/core/storage`.
 *
 * No Runtime is started here; only the abstraction itself is verified:
 * - metadata is isolated per namespace;
 * - upload / download URLs carry the prefix;
 * - `createStorageFactory` creates independent instances per context.
 */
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

describe("StorageService", () => {
  test("the full store / get / metadata / delete flow", async () => {
    const { sql, db } = createSql();
    try {
      const storage = new StorageService({ sql });
      const id = await storage.store(new TextEncoder().encode("hello"), {
        contentType: "text/plain",
      });

      expect(storage.getMetadata(id)).toMatchObject({
        _id: id,
        contentType: "text/plain",
        size: 5,
      });
      expect(new TextDecoder().decode((await storage.get(id))!)).toBe("hello");
      expect(storage.getUrl(id)).toBe(`/_storage/file/${id}`);
      expect(await storage.delete(id)).toBe(true);
      expect(await storage.get(id)).toBeNull();
    } finally {
      db.close();
    }
  });

  test("namespaces isolate metadata and URLs carry the prefix", async () => {
    const { sql, db } = createSql();
    try {
      const app = new StorageService({ sql, prefix: "/v1" });
      const component = new StorageService({ sql, namespace: "counter", prefix: "/v1" });

      const appId = await app.store(new TextEncoder().encode("app"));
      const componentId = await component.store(new TextEncoder().encode("component"));

      expect(app.list().files.map((file) => file._id)).toEqual([appId]);
      expect(component.list().files.map((file) => file._id)).toEqual([componentId]);
      expect(app.getUrl(appId)).toBe(`/v1/_storage/file/${appId}`);
      expect(component.getUrl(componentId)).toBe(
        `/v1/_storage/file/${componentId}?component=counter`,
      );
    } finally {
      db.close();
    }
  });

  test("createStorageFactory creates an instance per context", async () => {
    const { sql, db } = createSql();
    try {
      const factory = createStorageFactory({});
      const app = factory({ sql, env: {}, namespace: "", prefix: "/v1" });
      const component = factory({ sql, env: {}, namespace: "counter" });

      expect(app.namespace).toBe("");
      expect(component.namespace).toBe("counter");
      const id = await component.store(new TextEncoder().encode("c"));
      expect(app.getMetadata(id)).toBeNull();
      expect(component.getMetadata(id)).not.toBeNull();
    } finally {
      db.close();
    }
  });

  test("a missing sql / persistence gives a clear error", () => {
    expect(() => new StorageService({})).toThrow(/requires `sql` or `persistence`/);
  });
});
