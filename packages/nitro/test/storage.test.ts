/** 文件存储适配器的迁移与回退行为回归测试。 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@vultro/cli/sqlite-bun";
import { createStorageKv } from "../src/runtime/storage.ts";

const cleanup: Array<() => void> = [];

afterEach(() => {
  for (const task of cleanup.splice(0)) task();
});

function createStore() {
  const directory = mkdtempSync(join(tmpdir(), "vultro-storage-"));
  const { database, close } = openDatabase(":memory:");
  cleanup.push(() => {
    close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, database };
}

describe("createStorageKv", () => {
  test("递归创建尚不存在的存储目录", async () => {
    const root = mkdtempSync(join(tmpdir(), "vultro-storage-dir-"));
    const { database, close } = openDatabase(":memory:");
    cleanup.push(() => {
      close();
      rmSync(root, { recursive: true, force: true });
    });
    const directory = join(root, "nested", "files", "objects");
    await createStorageKv(database, directory);
    expect(existsSync(directory)).toBe(true);
  });
  test("迁移遇到无效键时跳过并继续启动", async () => {
    const { directory, database } = createStore();
    await database.exec(
      "CREATE TABLE _vultro_kv (key TEXT PRIMARY KEY, value BLOB NOT NULL)",
    );
    await database
      .prepare("INSERT INTO _vultro_kv (key, value) VALUES (?, ?)")
      .bind("storage/objects/not-a-valid-id", new TextEncoder().encode("x"))
      .run();
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      await createStorageKv(database, directory);
    } finally {
      console.warn = originalWarn;
    }
    expect(warnings.some((line) => line.includes("not-a-valid-id"))).toBe(true);
  });

  test("迁移旧 BLOB 不覆盖已存在的新对象文件", async () => {
    const { directory, database } = createStore();
    const id = "b".repeat(36);
    const key = `storage/objects/${id}`;
    await database.exec(
      "CREATE TABLE _vultro_kv (key TEXT PRIMARY KEY, value BLOB NOT NULL)",
    );
    await database
      .prepare("INSERT INTO _vultro_kv (key, value) VALUES (?, ?)")
      .bind(key, new TextEncoder().encode("old-snapshot"))
      .run();
    writeFileSync(join(directory, id), "new-write");

    const kv = await createStorageKv(database, directory);
    expect(
      new TextDecoder().decode((await kv.getItemRaw?.(key)) as Uint8Array),
    ).toBe("new-write");
    // EEXIST 成功分支不能遗留临时副本。
    expect(readdirSync(directory)).toEqual([id]);
    const row = await database
      .prepare("SELECT key FROM _vultro_kv WHERE key = ?")
      .bind(key)
      .get();
    expect(row).toBeNull();
  });

  test("迁移遇到同名目录时保留旧 BLOB 并跳过", async () => {
    const { directory, database } = createStore();
    const id = "d".repeat(36);
    const key = `storage/objects/${id}`;
    const bytes = new TextEncoder().encode("legacy-dir-conflict");
    await database.exec(
      "CREATE TABLE _vultro_kv (key TEXT PRIMARY KEY, value BLOB NOT NULL)",
    );
    await database
      .prepare("INSERT INTO _vultro_kv (key, value) VALUES (?, ?)")
      .bind(key, bytes)
      .run();
    mkdirSync(join(directory, id));

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    let kv: Awaited<ReturnType<typeof createStorageKv>>;
    try {
      kv = await createStorageKv(database, directory);
    } finally {
      console.warn = originalWarn;
    }

    expect(readdirSync(directory)).toEqual([id]);
    expect(warnings.some((line) => line.includes(id))).toBe(true);
    const row = await database
      .prepare("SELECT value FROM _vultro_kv WHERE key = ?")
      .bind(key)
      .get<{ value: Uint8Array }>();
    expect(row).not.toBeNull();
    expect(new TextDecoder().decode(row!.value)).toBe("legacy-dir-conflict");
    expect(
      new TextDecoder().decode((await kv!.getItemRaw?.(key)) as Uint8Array),
    ).toBe("legacy-dir-conflict");
  });

  test("文件缺失时回退旧 BLOB，删除对象时同时清理数据库记录", async () => {
    const { directory, database } = createStore();
    const kv = await createStorageKv(database, directory);
    const id = "550e8400-e29b-41d4-a716-446655440000";
    const key = `storage/objects/${id}`;
    const bytes = new TextEncoder().encode("legacy-bytes");
    await database
      .prepare("INSERT INTO _vultro_kv (key, value) VALUES (?, ?)")
      .bind(key, bytes)
      .run();

    expect(await kv.getItemRaw?.(key)).toEqual(bytes);

    // 文件路径读取失败（目录占位）时仍优先回退数据库中的旧 BLOB。
    mkdirSync(join(directory, id));
    expect(await kv.getItemRaw?.(key)).toEqual(bytes);
    rmSync(join(directory, id), { recursive: true, force: true });

    await kv.removeItem(key);
    expect(await kv.getItemRaw?.(key)).toBeNull();
  });

  test("接受 36 位十六进制与 UUID 形式的 storage ID", async () => {
    const { directory, database } = createStore();
    const kv = await createStorageKv(database, directory);
    for (const id of [
      "0123456789abcdef0123456789abcdef0123",
      "01234567-89ab-cdef-0123-456789abcdef",
    ]) {
      const key = `storage/objects/${id}`;
      const bytes = new TextEncoder().encode(id);
      await kv.setItemRaw?.(key, bytes);
      expect(await kv.getItemRaw?.(key)).toEqual(bytes);
    }
    const keys = await kv.getKeys?.("storage/objects/");
    expect(keys).toContain(
      "storage/objects/0123456789abcdef0123456789abcdef0123",
    );
    expect(keys).toContain(
      "storage/objects/01234567-89ab-cdef-0123-456789abcdef",
    );
  });
});
