/** 将 Convex 文件内容写入本地目录，文件元数据与上传凭据由 SQLite 保存。 */
import { constants } from "node:fs";
import {
  access,
  link,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { KeyValueStore, SqlDatabase } from "@vultro/core";

const objectPrefix = "storage/objects/";

/** 目录同步不受支持/权限受限时降级的错误码；真实 I/O 错误仍需抛出。 */
const UNSUPPORTED_DIR_SYNC = new Set([
  "EACCES",
  "EINVAL",
  "ENOTSUP",
  "EOPNOTSUPP",
  "EPERM",
]);
const warnedUnsyncedDirectories = new Set<string>();

/** 持久化目录项；不支持目录 fsync 的环境降级为一次警告，其它失败仍需处理。 */
async function syncDirectory(directory: string): Promise<void> {
  // Windows 不支持直接打开并 fsync 目录，跳过目录同步仍保证 rename 完成。
  if (process.platform === "win32") return;
  let handle;
  try {
    handle = await open(directory, "r");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && UNSUPPORTED_DIR_SYNC.has(code)) {
      warnUnsyncedDirectory(directory, code);
      return;
    }
    throw error;
  }
  try {
    await handle.sync();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && UNSUPPORTED_DIR_SYNC.has(code)) {
      warnUnsyncedDirectory(directory, code);
      return;
    }
    throw error;
  } finally {
    await handle.close();
  }
}

/** 同一目录只输出一次降级警告，避免每次上传/启动刷屏。 */
function warnUnsyncedDirectory(directory: string, code: string): void {
  const key = `${directory}:${code}`;
  if (warnedUnsyncedDirectories.has(key)) return;
  warnedUnsyncedDirectories.add(key);
  console.warn(
    `[vultro] 当前文件系统无法同步目录 ${directory}（${code}），继续使用现有持久化语义`,
  );
}

/**
 * 创建存储目录并持久化所有新建目录在父目录中的目录项。
 *
 * 迁移会在文件写好后删除数据库旧 BLOB；仅 fsync 新目录自身不能保证掉电后
 * 其父目录项仍可见，因此需要逐级同步新目录的父目录。
 */
async function ensureStorageDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  // 即使目录已存在也补同步完整父目录链，确保上次初始化中断留下的目录项已持久化。
  let current = resolve(directory);
  while (true) {
    const parent = dirname(current);
    await syncDirectory(parent);
    if (parent === current) break;
    current = parent;
  }
}

/** 打开文件存储并迁移旧版 BLOB，保持现有 storage ID 和下载 URL 可用。 */
export async function createStorageKv(
  db: SqlDatabase,
  directory: string,
): Promise<KeyValueStore> {
  await ensureStorageDirectory(directory);
  await db.exec(
    "CREATE TABLE IF NOT EXISTS _vultro_kv (key TEXT PRIMARY KEY, value BLOB NOT NULL)",
  );
  const read = db.prepare("SELECT value FROM _vultro_kv WHERE key = ?");
  const write = db.prepare(
    "INSERT OR REPLACE INTO _vultro_kv (key, value) VALUES (?, ?)",
  );
  const remove = db.prepare("DELETE FROM _vultro_kv WHERE key = ?");
  const list = db.prepare("SELECT key FROM _vultro_kv WHERE instr(key, ?) = 1");

  // storageId 会经由 HTTP 路径传入。只接受 36 位十六进制或带连字符的 UUID，
  // 既兼容旧版 UUID，也确保它是单个文件名而不包含路径分隔符。
  function objectPath(key: string): string | null {
    const id = key.slice(objectPrefix.length);
    return key.startsWith(objectPrefix) && /^[0-9a-f-]{36}$/i.test(id)
      ? join(directory, id)
      : null;
  }

  async function writeObject(
    key: string,
    value: Uint8Array,
    options: { overwrite?: boolean } = {},
  ): Promise<void> {
    const path = objectPath(key);
    if (!path) throw new Error(`无效的 Convex 文件键：${key}`);
    // 先写同目录的临时文件再发布，读取方不会看到只写了一部分的内容。
    const temporaryPath = `${path}.${crypto.randomUUID()}.tmp`;
    try {
      // 显式写入并 fsync 临时文件；Node 与 Bun 的 fs.promises.writeFile 类型
      // 对 flush 选项支持不一致，用 FileHandle.sync() 保证跨运行时兼容。
      const handle = await open(temporaryPath, "w");
      try {
        await handle.writeFile(value);
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (options.overwrite === false) {
        try {
          // 旧 BLOB 迁移只在目标文件不存在时恢复，避免覆盖重载期间的新写入。
          await link(temporaryPath, path);
          await rm(temporaryPath, { force: true }).catch(() => undefined);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            // 目标文件已存在时保留现有文件，但必须清理本次写入的临时副本。
            await rm(temporaryPath, { force: true }).catch(() => undefined);
            // 同名目录等非文件路径也会触发 EEXIST；只有普通可读文件才算迁移成功，
            // 否则抛出错误让外层保留旧 BLOB，避免删除数据库副本后对象丢失。
            const info = await stat(path);
            if (!info.isFile()) {
              throw new Error(`目标路径已存在但不是普通文件：${path}`);
            }
            await access(path, constants.R_OK);
            return;
          }
          throw error;
        }
      } else {
        await rename(temporaryPath, path);
      }
      // 文件内容已 flush 后仍需同步目录项；失败时保留旧 BLOB，避免崩溃后丢失文件。
      await syncDirectory(directory);
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  const legacy = db.prepare(
    "SELECT key, value FROM _vultro_kv WHERE key GLOB 'storage/objects/*' ORDER BY key LIMIT 1 OFFSET ?",
  );
  // 每次只读一个 BLOB。文件写好后才删旧记录，启动中断时可重试这一条；
  // 无法迁移的损坏/无效键跳过并记录，避免一条坏记录阻断整个插件启动。
  type LegacyObject = { key: string; value: Uint8Array };
  let skipped = 0;
  while (true) {
    const row = await legacy.bind(skipped).get<LegacyObject>();
    if (!row) break;
    try {
      // 只补写缺失文件；若目标已存在（例如新实例已写入新内容），保留新文件。
      await writeObject(row.key, row.value, { overwrite: false });
      await remove.bind(row.key).run();
    } catch (error) {
      skipped += 1;
      console.warn(
        `[vultro] 跳过无法迁移的旧文件记录 ${row.key}：${error instanceof Error ? error.message : String(error)}`,
      );
    }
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
        if (path) {
          await rm(path, { force: true });
          // 先持久化目录项删除，再删除数据库副本，避免掉电后已删除文件复活。
          await syncDirectory(directory);
        }
        // 迁移失败时旧 BLOB 可能仍保留在同键数据库记录中，需要一并删除。
        await remove.bind(key).run();
        return;
      }
      await remove.bind(key).run();
    },
    async getItemRaw(key) {
      const path = objectPath(key);
      if (!path) return null;
      try {
        return new Uint8Array(await readFile(path));
      } catch (error) {
        // 文件迁移失败时旧 BLOB 仍在数据库里；读取失败时优先回退旧副本。
        const row = await read.bind(key).get<{ value: string | Uint8Array }>();
        if (row && row.value !== undefined) return row.value;
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    async setItemRaw(key, value) {
      await writeObject(key, value);
      // 成功写入新文件后移除可能遗留的同键旧 BLOB，避免重启时旧内容复活。
      await remove.bind(key).run();
    },
    async getKeys(prefix = "") {
      const rows = await list.bind(prefix).all<{ key: string }>();
      const keys = new Set(rows.map(({ key }) => key));
      // 对象文件不写入 _vultro_kv，需要合并目录中的有效 storage ID。
      if (objectPrefix.startsWith(prefix) || prefix.startsWith(objectPrefix)) {
        try {
          for (const file of await readdir(directory)) {
            if (!/^[0-9a-f-]{36}$/i.test(file)) continue;
            const key = objectPrefix + file;
            if (key.startsWith(prefix)) keys.add(key);
          }
        } catch (error) {
          // 仅忽略目录尚不存在的错误，权限与 I/O 错误必须让调用方感知。
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      return [...keys];
    },
  };
}
