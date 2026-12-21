/** 将 Convex 文件内容写入本地目录，文件元数据与上传凭据由 SQLite 保存。 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { KeyValueStore, SqlDatabase } from "@vultro/core";

const objectPrefix = "storage/objects/";

/** 打开文件存储并迁移旧版 BLOB，保持现有 storage ID 和下载 URL 可用。 */
export async function createStorageKv(
  db: SqlDatabase,
  directory: string,
): Promise<KeyValueStore> {
  await mkdir(directory, { recursive: true });
  await db.exec(
    "CREATE TABLE IF NOT EXISTS _vultro_kv (key TEXT PRIMARY KEY, value BLOB NOT NULL)",
  );
  const read = db.prepare("SELECT value FROM _vultro_kv WHERE key = ?");
  const write = db.prepare(
    "INSERT OR REPLACE INTO _vultro_kv (key, value) VALUES (?, ?)",
  );
  const remove = db.prepare("DELETE FROM _vultro_kv WHERE key = ?");
  const list = db.prepare("SELECT key FROM _vultro_kv WHERE instr(key, ?) = 1");

  // storageId 会经由 HTTP 路径传入。只接受 Core 生成的十六进制 ID，确保它是单个文件名。
  function objectPath(key: string): string | null {
    const id = key.slice(objectPrefix.length);
    return key.startsWith(objectPrefix) && /^[0-9a-f]{36}$/.test(id)
      ? join(directory, id)
      : null;
  }

  async function writeObject(key: string, value: Uint8Array): Promise<void> {
    const path = objectPath(key);
    if (!path) throw new Error(`无效的 Convex 文件键：${key}`);
    // 先写同目录的临时文件再重命名，读取方不会看到只写了一部分的内容。
    const temporaryPath = `${path}.${crypto.randomUUID()}.tmp`;
    try {
      await writeFile(temporaryPath, value, { flush: true });
      await rename(temporaryPath, path);
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  const legacy = db.prepare(
    "SELECT key, value FROM _vultro_kv WHERE key GLOB 'storage/objects/*' ORDER BY key LIMIT 1",
  );
  // 每次只读一个 BLOB。文件写好后才删旧记录，启动中断时可重试这一条。
  type LegacyObject = { key: string; value: Uint8Array };
  for (
    let row = await legacy.get<LegacyObject>();
    row;
    row = await legacy.get<LegacyObject>()
  ) {
    await writeObject(row.key, row.value);
    await remove.bind(row.key).run();
  }

  return {
    async getItem(key) {
      const row = await read.bind(key).get<{ value: string | Uint8Array }>();
      if (!row) return null;
      // 兼容 SQLite 以 TEXT 或旧版 BLOB 保存的 JSON 元数据。
      return JSON.parse(
        typeof row.value === "string"
          ? row.value
          : new TextDecoder().decode(row.value),
      );
    },
    async setItem(key, value) {
      await write.bind(key, JSON.stringify(value ?? null)).run();
    },
    async removeItem(key) {
      if (key.startsWith(objectPrefix)) {
        const path = objectPath(key);
        if (path) await rm(path, { force: true });
        return;
      }
      await remove.bind(key).run();
    },
    async getItemRaw(key) {
      const path = objectPath(key);
      if (!path) return null;
      try {
        return await readFile(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    setItemRaw: writeObject,
    async getKeys(prefix) {
      const rows = await list.bind(prefix ?? "").all<{ key: string }>();
      return rows.map(({ key }) => key);
    },
  };
}
