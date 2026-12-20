/** 将 Convex 文件内容写入本地目录，文件元数据与上传凭据由 SQLite 保存。 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import type { KeyValueStore } from "@vultro/core";

const objectPrefix = "storage/objects/";

/** 打开文件存储并迁移旧版 BLOB，保持现有 storage ID 和下载 URL 可用。 */
export async function createStorageKv(
  db: Database,
  directory: string,
): Promise<KeyValueStore> {
  await mkdir(directory, { recursive: true });
  db.run(
    "CREATE TABLE IF NOT EXISTS _vultro_kv (key TEXT PRIMARY KEY, value BLOB NOT NULL)",
  );
  const read = db.query<{ value: string }, [string]>(
    "SELECT value FROM _vultro_kv WHERE key = ?",
  );
  const write = db.query(
    "INSERT OR REPLACE INTO _vultro_kv (key, value) VALUES (?, ?)",
  );
  const remove = db.query("DELETE FROM _vultro_kv WHERE key = ?");
  const list = db.query<{ key: string }, [string]>(
    "SELECT key FROM _vultro_kv WHERE instr(key, ?) = 1",
  );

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

  const legacy = db.query<{ key: string; value: Uint8Array }, []>(
    "SELECT key, value FROM _vultro_kv WHERE key GLOB 'storage/objects/*' ORDER BY key LIMIT 1",
  );
  // 每次只读一个 BLOB。文件写好后才删旧记录，启动中断时可重试这一条。
  for (let row = legacy.get(); row; row = legacy.get()) {
    await writeObject(row.key, row.value);
    remove.run(row.key);
  }

  return {
    async getItem(key) {
      const row = read.get(key);
      return row ? JSON.parse(row.value) : null;
    },
    async setItem(key, value) {
      write.run(key, JSON.stringify(value ?? null));
    },
    async removeItem(key) {
      if (key.startsWith(objectPrefix)) {
        const path = objectPath(key);
        if (path) await rm(path, { force: true });
        return;
      }
      remove.run(key);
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
      return list.all(prefix ?? "").map(({ key }) => key);
    },
  };
}
