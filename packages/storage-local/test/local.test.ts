import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { StorageSql, StorageSqlValue } from "@vultro/core/storage";
import { createLocalStorage, localStorage } from "../src/index.ts";

/** 本地文件夹后端：验证默认目录、命名空间与配置选择器。 */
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
  test("localStorage 返回可序列化选择器", () => {
    expect(localStorage({ root: "/data/blobs" })).toEqual({
      name: "local",
      runtimes: ["bun", "node"],
      module: "@vultro/storage-local",
      exportName: "createLocalStorage",
      options: { root: "/data/blobs" },
      create: expect.any(Function),
    });
  });

  test("字节写入本地目录，元数据进 SQLite", async () => {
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

      // 组件命名空间会成为目录的一部分，避免不同 namespace 互相覆盖。
      const onDisk = await Bun.file(join(root, `counter/objects/${id}`)).text();
      expect(onDisk).toBe("local");
      expect(new TextDecoder().decode((await storage.get(id))!)).toBe("local");
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
