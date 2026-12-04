/**
 * ============================================================================
 * 本地磁盘 BlobStore
 * ============================================================================
 *
 * 把文件字节写到进程所在机器的某个目录。Bun / Node runtime 的默认
 * `ctx.storage` 后端就是它（元数据在原生 SQLite，字节在这个目录）。
 *
 * 它依赖 `node:fs`，因此是单独的 `@vultro/storage-local` 包；Cloudflare
 * Worker 不导入它，也就不会把 Node 内建模块带进产物。
 *
 * 目录布局：
 *
 * ```text
 * <root>/
 *   objects/
 *     <storageId>          # 文件字节
 *     <storageId>.meta.json # { contentType, size }，仅用于 HEAD / 下载类型
 * ```
 *
 * 为什么把 `contentType` 单独存一份：元数据表（SQLite）里已经有
 * `content_type`，但 `BlobStore` 是独立于元数据表的一层，`head()` 需要能
 * 单独回答「这个对象多大、什么类型」。把这两个字段写在旁挂的 JSON 里，
 * 就不必为了读一个 MIME 类型去查数据库，也让目录可以脱离数据库被审计。
 *
 * 安全注意：`storageId` 由运行时生成（32 位十六进制），但这里仍然做一次
 * 路径校验，防止未来有人把外部输入传进 `key` 造成目录穿越。
 */

import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import {
  createStorageFromContext,
  type BlobStore,
  type BlobStoreObject,
  type BlobStorePutOptions,
  type StorageBackend,
  type StorageFactory,
} from "@vultro/core/storage";

/** 旁挂元数据文件的后缀。 */
const META_SUFFIX = ".meta.json";

/** 本地磁盘后端选项。 */
export interface LocalBlobStoreOptions {
  /**
   * 根目录。传相对路径时相对于进程当前工作目录。
   *
   * 目录不存在会自动创建（`mkdir -p` 语义），首次启动不需要手工建目录。
   */
  root: string;
}

/** 旁挂元数据的形状。 */
interface LocalObjectMeta {
  contentType?: string;
  size: number;
}

/**
 * 创建本地磁盘 BlobStore。
 *
 * 所有 key 都相对于 `root`；写入前会把最终路径 `resolve` 一次并校验它仍在
 * `root` 之内，避免 `../` 之类的 key 逃出根目录。
 */
export function createLocalBlobStore(options: LocalBlobStoreOptions): BlobStore {
  const root = resolve(options.root);

  /**
   * 把逻辑 key 解析成绝对路径，并确认它没有逃出 root。
   *
   * `key` 里含 `/`（`objects/<id>`）是正常的——那只是子目录。危险的是
   * `..` 造成的向上穿越，所以比较的是最终路径的前缀。
   */
  function pathOf(key: string): string {
    const full = resolve(root, key);
    // 允许 `full === root` 之外的所有子路径；加 `sep` 避免 `/root-evil`
    // 被误判成 `/root` 的子路径。
    if (full !== root && !full.startsWith(root + sep)) {
      throw new Error(`Blob key escapes the storage root: ${key}`);
    }
    return full;
  }

  return {
    kind: "local",
    async put(key, bytes, putOptions: BlobStorePutOptions = {}) {
      const file = pathOf(key);
      // 目录按需创建：`objects/<id>` 的父目录是 `objects/`。
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, bytes);
      const meta: LocalObjectMeta = {
        size: bytes.byteLength,
        ...(putOptions.contentType ? { contentType: putOptions.contentType } : {}),
      };
      await writeFile(`${file}${META_SUFFIX}`, JSON.stringify(meta), "utf8");
    },
    async get(key): Promise<BlobStoreObject | null> {
      const file = pathOf(key);
      try {
        const bytes = new Uint8Array(await readFile(file));
        const meta = await readMeta(file);
        return {
          bytes,
          ...(meta?.contentType ? { contentType: meta.contentType } : {}),
        };
      } catch (error) {
        // 文件不存在是正常情况（StorageService 会回退到 SQLite 副本）。
        if (isNotFound(error)) return null;
        throw error;
      }
    },
    async delete(key) {
      const file = pathOf(key);
      // `force: true` 让「删不存在的对象」也成功，与 S3 / R2 的语义一致。
      await rm(file, { force: true });
      await rm(`${file}${META_SUFFIX}`, { force: true });
    },
    async head(key) {
      const file = pathOf(key);
      try {
        const info = await stat(file);
        const meta = await readMeta(file);
        return {
          size: info.size,
          ...(meta?.contentType ? { contentType: meta.contentType } : {}),
        };
      } catch (error) {
        if (isNotFound(error)) return null;
        throw error;
      }
    },
  };
}

/** 读取旁挂元数据；缺失或损坏时返回 null（不影响字节读取）。 */
async function readMeta(file: string): Promise<LocalObjectMeta | null> {
  try {
    const raw = await readFile(`${file}${META_SUFFIX}`, "utf8");
    const parsed = JSON.parse(raw) as Partial<LocalObjectMeta>;
    if (typeof parsed.size !== "number") return null;
    return {
      size: parsed.size,
      ...(typeof parsed.contentType === "string"
        ? { contentType: parsed.contentType }
        : {}),
    };
  } catch {
    // 元数据文件是可选的：没有它仍然能读字节，只是拿不到 contentType。
    return null;
  }
}

/** Node/Bun 的文件不存在错误码是 `ENOENT`。 */
function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: string }).code === "ENOENT"
  );
}

/** 供测试 / 调试使用：把 key 拼成实际路径。 */
export function localBlobPath(root: string, key: string): string {
  return join(resolve(root), key);
}

/** `createLocalStorage` 的选项。 */
export interface LocalStorageOptions {
  /** 字节目录；不传时用 `.vultro/blobs`（相对进程 cwd）。 */
  root?: string;
  /** `"none"` 关闭外部字节后端；否则传自定义 BlobStore。 */
  blobs?: "none" | BlobStore;
}

/**
 * Bun / Node 的默认 Storage 工厂：原生 SQLite 元数据 + 本地文件夹。
 *
 * 两个运行时只在「SQLite 驱动」上不同，文件存储语义完全一致；把这段
 * 组合放在 `@vultro/storage-local`，Node 不需要依赖 runtime-bun。
 */
export function createLocalStorage(options: LocalStorageOptions = {}): StorageFactory {
  const root = options.root ?? join(process.cwd(), ".vultro", "blobs");
  return (context) => {
    const blobs =
      options.blobs === "none"
        ? undefined
        : (options.blobs ?? createLocalBlobStore({ root }));
    return createStorageFromContext(context, blobs);
  };
}

/** 配置层选择器：`storage: localStorage()`。 */
export function localStorage(options: LocalStorageOptions = {}): StorageBackend {
  return {
    name: "local",
    runtimes: ["bun", "node"],
    module: "@vultro/storage-local",
    exportName: "createLocalStorage",
    options: { ...(options.root ? { root: options.root } : {}) },
    create: (runtime) => {
      if (runtime !== "bun" && runtime !== "node") {
        throw new Error(`localStorage only supports bun/node, got `);
      }
      return createLocalStorage(options);
    },
  };
}
