import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { StorageSql, StorageSqlValue } from "@vultro/core/storage";
import { createLocalStorage, localStorage } from "../src/index.ts";

/** Local folder backend: verifies the default directory, namespaces and the config selector. */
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

describe("local storage backend", () => {
  test("localStorage returns a serializable selector", () => {
    expect(localStorage({ root: "/data/blobs" })).toEqual({
      name: "local",
      runtimes: ["bun", "node"],
      module: "@vultro/storage-local",
      exportName: "createLocalStorage",
      options: { root: "/data/blobs" },
      create: expect.any(Function),
    });
  });

  test("writes bytes to the local directory and metadata to SQLite", async () => {
    const root = mkdtempSync(join(tmpdir(), "vultro-storage-local-"));
    const { sql, db } = createSql();
    try {
      const storage = createLocalStorage({ root })({
        sql,
        env: {},
        namespace: "counter",
      });
      const id = await storage.store(new TextEncoder().encode("local"));
      expect(storage.blobstore).toBe("local");

      // The component namespace becomes part of the directory so different
      // namespaces cannot overwrite each other.
      const onDisk = await Bun.file(join(root, `counter/objects/${id}`)).text();
      expect(onDisk).toBe("local");
      expect(new TextDecoder().decode((await storage.get(id))!)).toBe("local");
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
