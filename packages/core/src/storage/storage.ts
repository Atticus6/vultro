import type { BlobStore } from "./blob-store.ts";

/**
 * ============================================================================
 * 文件存储（ctx.storage）
 * ============================================================================
 *
 * Convex 的 `ctx.storage` 是「先拿上传地址，再上传文件，最后把 storageId 写进
 * 文档」的流程。`@vultro/core/storage` 把它抽象成平台无关的 `Storage` 接口，并提供
 * 一个默认实现 `StorageService`：
 *
 * - **元数据**由 `StoragePersistence` 持久化：Cloudflare 是 DO SQLite / D1，
 *   Bun / Node 是原生 SQLite 适配器；
 * - **字节**由 `BlobStore` 持久化：Cloudflare 默认 R2，Bun / Node 默认本地
 *   文件夹；未配置时回退到元数据表里的 base64 副本；
 * - 上传 token 单独一张表，一次性使用并带过期时间，避免任意人往 deployment
 *   里写文件；
 * - 下载 URL 默认返回相对路径 `/_storage/file/<id>`，同源前端可以直接放进
 *   `<img src>`；如果配置了 `deploymentUrl`，则返回绝对地址。
 *
 * 各运行时只需要在启动时传一个 `StorageFactory`（见 `factory.ts`），
 * Runtime 会按 namespace 创建对应的 `Storage` 实例。
 */

/**
 * 存储层用到的最小同步 SQL 接口。
 *
 * 这里不直接依赖 `@vultro/core` 的 `SqlExecutor`，保证 storage 包可以独立
 * 发布 / 复用；结构上二者完全兼容（DO SQLite、bun:sqlite、node:sqlite 都能
 * 直接传入）。
 */
export type StorageSqlValue = string | number | null;

export interface StorageSql {
  exec<T = Record<string, unknown>>(sql: string, ...params: StorageSqlValue[]): T[];
  transactionSync?<T>(fn: () => T): T;
}

/** 单个文件的大小上限（25MB）。 */
export const MAX_STORAGE_BYTES = 25 * 1024 * 1024;

/** 上传 token 的有效期（1 小时）。 */
const UPLOAD_TOKEN_TTL_MS = 60 * 60 * 1000;

/** `ctx.storage.getMetadata()` / dashboard 返回的文件元数据。 */
export interface FileMetadata {
  _id: string;
  _creationTime: number;
  contentType?: string;
  sha256: string;
  size: number;
}

/** 文件列表项：元数据 + 可直接访问的 URL。 */
export interface StorageFile extends FileMetadata {
  url: string;
}

export interface StorageListOptions {
  limit?: number;
  offset?: number;
}

export interface StorageListResult {
  files: StorageFile[];
  total: number;
  limit: number;
  offset: number;
}

/** 快照中的文件内容（base64）。 */
export interface StorageSnapshotFile {
  id: string;
  createdAt: number;
  contentType?: string;
  sha256: string;
  size: number;
  dataBase64: string;
}

export interface StorageServiceOptions {
  /**
   * 同步 SQL 执行器（DO SQLite / bun:sqlite / node:sqlite）。
   *
   * 与 `persistence` 二选一：普通运行时传 `sql`，由
   * `SqlStoragePersistence` 直接读写元数据表；D1 等异步后端传
   * `persistence`，`sql` 会被忽略。
   */
  sql?: StorageSql;
  /**
   * 自定义元数据持久化；D1 直连、内存镜像等异步后端使用。
   *
   * 未配置时要求提供 `sql`，否则无法保存文件元数据。
   */
  persistence?: StoragePersistence;
  /**
   * deployment 的公开地址，例如 `https://play.example.workers.dev`。
   *
   * - 配置后 `getUrl` / `generateUploadUrl` 返回绝对地址；
   * - 未配置时返回相对路径，适合同源前端与本地开发。
   */
  deploymentUrl?: string;
  /**
   * Worker 的路由前缀（例如 `"v1"` / `"/v1"`）。
   *
   * 未配置 `deploymentUrl` 时，`getUrl` / `generateUploadUrl` 会返回
   * `/<prefix>/_storage/...` 这样的相对地址，保证同源前端请求先经过 Worker
   * 的前缀剥离逻辑；否则 `fetch("/_storage/upload")` 会 404。
   */
  prefix?: string;
  /** 组件命名空间；空字符串表示 app。 */
  namespace?: string;
  /**
   * 文件字节的后端。配置后元数据仍留在 SQLite / D1，但字节双写到这里，
   * 读取优先走它；后端不可用 / 对象被清理时回退到 SQLite 的 base64 副本。
   *
   * 不同平台用不同实现：Cloudflare 传 R2，Bun 传本地磁盘或 S3。
   */
  blobs?: BlobStore;
}

export interface StorageRow {
  id: string;
  sha256: string;
  size: number;
  content_type: string | null;
  created_at: number;
}

/** 文件元数据 + 内容的持久化行。 */
export interface StorageRowRecord extends StorageRow {
  data: string;
  namespace: string;
}

/**
 * StorageService 的持久化后端。
 *
 * SQLite 实现直接执行 SQL；D1 直连模式使用内存镜像 + 异步批量写入，
 * 这样 `list/getMetadata` 等同步 dashboard 方法不需要改成 async。
 */
export interface StoragePersistence {
  initialize(): void;
  load?(): Promise<void>;
  flush?(): Promise<void>;
  insertFile(row: StorageRowRecord): void;
  getFile(id: string, namespace: string): StorageRowRecord | undefined;
  listFiles(namespace: string, limit: number, offset: number): StorageRowRecord[];
  countFiles(namespace: string): number;
  deleteFile(id: string, namespace: string): boolean;
  allFiles(namespace: string): StorageRowRecord[];
  replaceAll(files: StorageSnapshotFile[], namespace: string): void | Promise<void>;
  insertUpload(
    token: string,
    createdAt: number,
    expiresAt: number,
    namespace: string,
  ): void;
  cleanExpiredUploads(now: number): void;
  consumeUpload(token: string, now: number): { token: string; namespace: string } | null;
}

/**
 * 文件存储的高层接口（`ctx.storage` 的完整能力）。
 *
 * Runtime 只依赖这个接口，因此 Cloudflare 的 DO SQLite + R2、Bun / Node 的
 * 原生 SQLite + 本地文件夹，以及任何自定义实现都可以直接替换。
 */
export interface Storage {
  /** 当前实例所属的组件命名空间；空字符串表示 app。 */
  readonly namespace: string;
  /** 是否配置了外部字节后端（保留旧 dashboard 字段名）。 */
  readonly r2Enabled: boolean;
  /** 当前字节后端类型（`r2` / `s3` / `local`）；未配置时是 `false`。 */
  readonly blobstore: string | false;
  load(): Promise<void>;
  flush(): Promise<void>;
  store(
    value: Blob | ArrayBuffer | Uint8Array,
    options?: { contentType?: string },
  ): Promise<string>;
  get(storageId: string): Promise<Uint8Array | null>;
  getMetadata(storageId: string): FileMetadata | null;
  delete(storageId: string): Promise<boolean>;
  getUrl(storageId: string): string | null;
  generateUploadUrl(): string;
  consumeUploadToken(token: string): string | null;
  handleUpload(request: Request, token: string): Promise<Response>;
  handleUploadBody(request: Request): Promise<Response>;
  handleDownload(storageId: string): Promise<Response>;
  list(options?: StorageListOptions): StorageListResult;
  exportAll(): StorageSnapshotFile[];
  replaceAll(files: StorageSnapshotFile[]): Promise<void>;
  count(): number;
}

/** 默认 SQLite 持久化实现，逻辑与旧版 StorageService 完全一致。 */
export class SqlStoragePersistence implements StoragePersistence {
  private readonly sql: StorageSql;

  constructor(sql: StorageSql) {
    this.sql = sql;
  }

  initialize(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS _vultro_storage_files (
        id TEXT PRIMARY KEY,
        sha256 TEXT NOT NULL,
        size INTEGER NOT NULL,
        content_type TEXT,
        created_at REAL NOT NULL,
        data TEXT NOT NULL,
        namespace TEXT NOT NULL DEFAULT ''
      )
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS _vultro_storage_uploads (
        token TEXT PRIMARY KEY,
        created_at REAL NOT NULL,
        expires_at REAL NOT NULL,
        namespace TEXT NOT NULL DEFAULT ''
      )
    `);
    this.ensureNamespaceColumn("_vultro_storage_files");
    this.ensureNamespaceColumn("_vultro_storage_uploads");
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS _vultro_storage_created_ns
      ON _vultro_storage_files (namespace, created_at DESC, id)
    `);
  }

  private ensureNamespaceColumn(table: string): void {
    const columns = this.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`);
    if (!columns.some((column) => column.name === "namespace")) {
      this.sql.exec(`ALTER TABLE ${table} ADD COLUMN namespace TEXT NOT NULL DEFAULT ''`);
    }
  }

  insertFile(row: StorageRowRecord): void {
    this.sql.exec(
      `INSERT INTO _vultro_storage_files
         (id, sha256, size, content_type, created_at, data, namespace)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      row.id,
      row.sha256,
      row.size,
      row.content_type,
      row.created_at,
      row.data,
      row.namespace,
    );
  }

  getFile(id: string, namespace: string): StorageRowRecord | undefined {
    return this.sql.exec<StorageRowRecord>(
      `SELECT id, sha256, size, content_type, created_at, data, namespace
       FROM _vultro_storage_files WHERE id = ? AND namespace = ?`,
      id,
      namespace,
    )[0];
  }

  listFiles(namespace: string, limit: number, offset: number): StorageRowRecord[] {
    return this.sql.exec<StorageRowRecord>(
      `SELECT id, sha256, size, content_type, created_at, data, namespace
       FROM _vultro_storage_files
       WHERE namespace = ?
       ORDER BY created_at DESC, id
       LIMIT ? OFFSET ?`,
      namespace,
      limit,
      offset,
    );
  }

  countFiles(namespace: string): number {
    const rows = this.sql.exec<{ total: number }>(
      `SELECT COUNT(*) AS total FROM _vultro_storage_files WHERE namespace = ?`,
      namespace,
    );
    return Number(rows[0]?.total ?? 0);
  }

  deleteFile(id: string, namespace: string): boolean {
    const existing = this.getFile(id, namespace);
    if (!existing) return false;
    this.sql.exec(
      `DELETE FROM _vultro_storage_files WHERE id = ? AND namespace = ?`,
      id,
      namespace,
    );
    return true;
  }

  allFiles(namespace: string): StorageRowRecord[] {
    return this.sql.exec<StorageRowRecord>(
      `SELECT id, sha256, size, content_type, created_at, data, namespace
       FROM _vultro_storage_files WHERE namespace = ? ORDER BY created_at, id`,
      namespace,
    );
  }

  insertUpload(
    token: string,
    createdAt: number,
    expiresAt: number,
    namespace: string,
  ): void {
    this.sql.exec(
      `INSERT INTO _vultro_storage_uploads
         (token, created_at, expires_at, namespace) VALUES (?, ?, ?, ?)`,
      token,
      createdAt,
      expiresAt,
      namespace,
    );
  }

  cleanExpiredUploads(now: number): void {
    this.sql.exec(`DELETE FROM _vultro_storage_uploads WHERE expires_at < ?`, now);
  }

  consumeUpload(token: string, now: number): { token: string; namespace: string } | null {
    const rows = this.sql.exec<{ token: string; namespace: string }>(
      `SELECT token, namespace FROM _vultro_storage_uploads
       WHERE token = ? AND expires_at >= ?`,
      token,
      now,
    );
    const row = rows[0];
    if (!row) return null;
    this.sql.exec(`DELETE FROM _vultro_storage_uploads WHERE token = ?`, token);
    return row;
  }

  replaceAll(files: StorageSnapshotFile[], namespace: string): void {
    const apply = () => {
      this.sql.exec(`DELETE FROM _vultro_storage_files WHERE namespace = ?`, namespace);
      for (const file of files) {
        if (!file.id || !file.dataBase64) {
          throw new Error("Snapshot storage entry is missing id or data");
        }
        const bytes = base64ToBytes(file.dataBase64);
        if (bytes.byteLength !== file.size) {
          throw new Error(`Snapshot file ${file.id} size mismatch`);
        }
        this.sql.exec(
          `INSERT INTO _vultro_storage_files
             (id, sha256, size, content_type, created_at, data, namespace)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          file.id,
          file.sha256,
          file.size,
          file.contentType ?? null,
          file.createdAt,
          file.dataBase64,
          namespace,
        );
      }
    };
    if (this.sql.transactionSync) {
      this.sql.transactionSync(apply);
    } else {
      this.sql.exec("BEGIN IMMEDIATE");
      try {
        apply();
        this.sql.exec("COMMIT");
      } catch (error) {
        this.sql.exec("ROLLBACK");
        throw error;
      }
    }
  }
}

/**
 * 纯 JS 的 base64 编码。
 *
 * `String.fromCharCode(...bytes)` 在文件较大时会超过调用栈参数上限，
 * 因此按 32KB 分块拼接；Bun 与 Cloudflare Workers 都提供 btoa。
 */
function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/** 把 Blob / ArrayBuffer / Uint8Array 统一成字节数组，并保留可用的 contentType。 */
async function readBytes(
  value: Blob | ArrayBuffer | Uint8Array,
): Promise<{ bytes: Uint8Array; contentType?: string }> {
  if (value instanceof Uint8Array) {
    return { bytes: value };
  }
  if (value instanceof ArrayBuffer) {
    return { bytes: new Uint8Array(value) };
  }
  if (typeof Blob !== "undefined" && value instanceof Blob) {
    return {
      bytes: new Uint8Array(await value.arrayBuffer()),
      ...(value.type ? { contentType: value.type } : {}),
    };
  }
  throw new Error("ctx.storage.store expects a Blob, ArrayBuffer or Uint8Array");
}

/** 计算 SHA-256，用于去重/校验和元数据展示。 */
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * 文件存储服务。
 *
 * Runtime 持有一个实例；HTTP 层（上传 / 下载）和 dashboard API 都复用它，
 * 保证「ctx.storage 写入的文件」和「Dashboard 里看到的文件」是同一份数据。
 */
export class StorageService implements Storage {
  private readonly deploymentUrl?: string;
  /** 相对 URL 使用的路由前缀（已去掉首尾斜杠）；空表示不添加。 */
  private readonly routePrefix?: string;
  /** 组件命名空间；空字符串表示 app。 */
  readonly namespace: string;
  /** 字节后端；未配置时字节只存 SQLite 的 base64 副本。 */
  private readonly blobs?: BlobStore;
  private readonly persistence: StoragePersistence;

  constructor(options: StorageServiceOptions = {}) {
    this.deploymentUrl = options.deploymentUrl?.replace(/\/+$/, "") || undefined;
    this.routePrefix = options.prefix?.trim().replace(/^\/+|\/+$/g, "") || undefined;
    this.namespace = options.namespace ?? "";
    this.blobs = options.blobs;
    if (!options.persistence && !options.sql) {
      throw new Error(
        "StorageService requires `sql` or `persistence` to store file metadata",
      );
    }
    this.persistence = options.persistence ?? new SqlStoragePersistence(options.sql!);
    this.persistence.initialize();
  }

  /** D1 直连模式加载元数据；SQLite 模式是 no-op。 */
  async load(): Promise<void> {
    await this.persistence.load?.();
  }

  /** 等待异步持久化（D1 模式）完成。 */
  async flush(): Promise<void> {
    await this.persistence.flush?.();
  }

  /**
   * Dashboard / 运维脚本用于判断当前是否有外部字节后端。
   *
   * 保留 `r2Enabled` 这个名字是为了不破坏已有的 dashboard 字段；它现在
   * 表示「配置了任意 BlobStore」，`blobstore` 返回具体类型。
   */
  get r2Enabled(): boolean {
    return this.blobs !== undefined;
  }

  /** 当前字节后端类型（`r2` / `s3` / `local`）；未配置时是 `false`。 */
  get blobstore(): string | false {
    return this.blobs?.kind ?? false;
  }

  /**
   * 逻辑对象 key：`<namespace>/objects/<id>`。
   *
   * **不含前缀**——前缀由各 BlobStore 自己加（R2 / S3 的 prefix、本地磁盘的
   * 根目录）。这样元数据可以在不同后端之间迁移而不需要改 key。
   */
  private objectKey(storageId: string): string {
    const namespace = this.namespace ? `${this.namespace}/` : "";
    return `${namespace}objects/${storageId}`;
  }

  /**
   * 保存文件并返回 storageId。
   *
   * mutation / action 都可以调用；query 只能读取（Runtime 会在 context 层
   * 拦截写操作）。
   */
  async store(
    value: Blob | ArrayBuffer | Uint8Array,
    options: { contentType?: string } = {},
  ): Promise<string> {
    const { bytes, contentType: blobContentType } = await readBytes(value);
    if (bytes.byteLength === 0) {
      throw new Error("Cannot store an empty file");
    }
    if (bytes.byteLength > MAX_STORAGE_BYTES) {
      throw new Error(
        `File is too large (${bytes.byteLength} bytes); limit is ${MAX_STORAGE_BYTES} bytes`,
      );
    }

    const id = crypto.randomUUID().replaceAll("-", "");
    const now = Date.now();
    const contentType = options.contentType ?? blobContentType;
    const sha256 = await sha256Hex(bytes);
    const dataBase64 = bytesToBase64(bytes);

    // 先写字节后端，再写元数据；字节写成功后 SQL 失败会清理对象，避免孤儿文件。
    if (this.blobs) {
      await this.blobs.put(this.objectKey(id), bytes, {
        contentType: contentType ?? "application/octet-stream",
      });
    }
    try {
      this.persistence.insertFile({
        id,
        sha256,
        size: bytes.byteLength,
        content_type: contentType ?? null,
        created_at: now,
        data: dataBase64,
        namespace: this.namespace,
      });
    } catch (error) {
      if (this.blobs) {
        await this.blobs.delete(this.objectKey(id)).catch(() => undefined);
      }
      throw error;
    }

    return id;
  }

  /** 读取文件字节；优先字节后端，失败或对象不存在时回退 SQLite。 */
  async get(storageId: string): Promise<Uint8Array | null> {
    if (this.blobs) {
      try {
        const object = await this.blobs.get(this.objectKey(storageId));
        if (object) return object.bytes;
      } catch {
        // 后端短暂不可用时继续尝试本地副本，保证文件仍可下载。
      }
    }
    const row = this.persistence.getFile(storageId, this.namespace);
    return row ? base64ToBytes(row.data) : null;
  }

  /** 读取元数据（不会加载文件内容）。 */
  getMetadata(storageId: string): FileMetadata | null {
    const row = this.persistence.getFile(storageId, this.namespace);
    return row ? rowToMetadata(row) : null;
  }

  /** 删除文件；返回是否真的删掉了数据。 */
  async delete(storageId: string): Promise<boolean> {
    const deleted = this.persistence.deleteFile(storageId, this.namespace);
    if (!deleted) return false;
    if (this.blobs) {
      await this.blobs.delete(this.objectKey(storageId)).catch(() => undefined);
    }
    return true;
  }

  /**
   * 拼接存储 URL 的基地址。
   *
   * - 配置了 `deploymentUrl`：用绝对地址（适配层已经把前缀拼进去了）；
   * - 未配置但配了 `prefix`：返回相对地址 `/v1/_storage/...`，让请求经过
   *   Worker 的前缀路由；
   * - 两者都没有：保持原来的纯相对路径。
   */
  private withBase(path: string): string {
    if (this.deploymentUrl) return `${this.deploymentUrl}${path}`;
    if (this.routePrefix) return `/${this.routePrefix}${path}`;
    return path;
  }

  /** 生成下载 URL；文件不存在时返回 null（与 Convex 行为一致）。 */
  getUrl(storageId: string): string | null {
    if (!this.getMetadata(storageId)) return null;
    return this.fileUrl(storageId);
  }

  private fileUrl(storageId: string): string {
    const suffix =
      this.namespace === "" ? "" : `?component=${encodeURIComponent(this.namespace)}`;
    const path = `/_storage/file/${encodeURIComponent(storageId)}${suffix}`;
    return this.withBase(path);
  }

  /**
   * 生成一次性上传地址。
   *
   * Convex 的客户端会先调用 mutation 里的 `ctx.storage.generateUploadUrl()`，
   * 然后 `fetch(url, { method: "POST", body: file })`，最后把返回的 storageId
   * 写回文档。这里用随机 token + 过期时间实现同样的流程。
   */
  generateUploadUrl(): string {
    const token = crypto.randomUUID().replaceAll("-", "");
    const now = Date.now();
    this.persistence.insertUpload(token, now, now + UPLOAD_TOKEN_TTL_MS, this.namespace);
    // 顺手清理过期 token，避免长期积累。
    this.persistence.cleanExpiredUploads(now);

    const path = `/_storage/upload?token=${encodeURIComponent(token)}`;
    return this.withBase(path);
  }

  /**
   * 校验并消费上传 token；成功返回它所属的 namespace，失败返回 null。
   *
   * 父 Runtime 用这个返回值把 token 路由到对应组件的 StorageService。
   */
  consumeUploadToken(token: string): string | null {
    const row = this.persistence.consumeUpload(token, Date.now());
    return row ? (row.namespace ?? "") : null;
  }

  /**
   * 处理 `POST /_storage/upload?token=...`。
   *
   * 返回 JSON `{ storageId }`，与 Convex 的上传接口一致。
   */
  async handleUpload(request: Request, token: string): Promise<Response> {
    const namespace = token ? this.consumeUploadToken(token) : null;
    if (namespace === null || namespace !== this.namespace) {
      return new Response(JSON.stringify({ error: "Invalid or expired upload token" }), {
        status: 401,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "access-control-allow-origin": "*",
        },
      });
    }
    return this.handleUploadBody(request);
  }

  /**
   * 已消费 token 后写入文件内容。
   *
   * Runtime 路由 token 时会先 consume，再调用目标 namespace 的这个方法。
   */
  async handleUploadBody(request: Request): Promise<Response> {
    const body = await request.arrayBuffer();
    if (body.byteLength === 0) {
      return new Response(JSON.stringify({ error: "Upload body is empty" }), {
        status: 400,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "access-control-allow-origin": "*",
        },
      });
    }

    const contentType = request.headers.get("content-type") ?? undefined;
    try {
      const storageId = await this.store(new Uint8Array(body), { contentType });
      return new Response(JSON.stringify({ storageId }), {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "access-control-allow-origin": "*",
        },
      });
    } catch (error) {
      return new Response(
        JSON.stringify({ error: error instanceof Error ? error.message : String(error) }),
        {
          status: 400,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "access-control-allow-origin": "*",
          },
        },
      );
    }
  }

  /** 处理 `GET /_storage/file/<id>`。 */
  async handleDownload(storageId: string): Promise<Response> {
    const metadata = this.getMetadata(storageId);
    if (!metadata) {
      return new Response(JSON.stringify({ error: "File not found" }), {
        status: 404,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "access-control-allow-origin": "*",
        },
      });
    }
    const bytes = await this.get(storageId);
    if (!bytes) {
      return new Response(JSON.stringify({ error: "File not found" }), {
        status: 404,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "access-control-allow-origin": "*",
        },
      });
    }

    return new Response(bytes as BodyInit, {
      headers: {
        "content-type": metadata.contentType ?? "application/octet-stream",
        "content-length": String(metadata.size),
        etag: `"${metadata.sha256}"`,
        "cache-control": "private, max-age=3600",
        "access-control-allow-origin": "*",
      },
    });
  }

  /** Dashboard 文件列表。 */
  list(options: StorageListOptions = {}): StorageListResult {
    const total = this.persistence.countFiles(this.namespace);
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
    const offset = Math.max(0, options.offset ?? 0);
    const rows = this.persistence.listFiles(this.namespace, limit, offset);

    return {
      files: rows.map((row) => ({ ...rowToMetadata(row), url: this.fileUrl(row.id) })),
      total,
      limit,
      offset,
    };
  }

  /** 导出全部文件内容，供 deployment snapshot 使用。 */
  exportAll(): StorageSnapshotFile[] {
    const rows = this.persistence.allFiles(this.namespace);
    return rows.map((row) => ({
      id: row.id,
      createdAt: Number(row.created_at),
      ...(row.content_type ? { contentType: row.content_type } : {}),
      sha256: row.sha256,
      size: Number(row.size),
      dataBase64: row.data,
    }));
  }

  /**
   * 用快照替换全部文件。
   *
   * 和文档恢复一样，删除 + 插入在同一个 SQLite 事务里完成，避免恢复一半。
   */
  async replaceAll(files: StorageSnapshotFile[]): Promise<void> {
    // 先把内容写入字节后端，再整体替换持久化元数据；这样恢复后下载 URL 立即有效。
    if (this.blobs) {
      const existing = this.persistence.allFiles(this.namespace);
      for (const row of existing) {
        await this.blobs.delete(this.objectKey(row.id)).catch(() => undefined);
      }
      for (const file of files) {
        await this.blobs.put(this.objectKey(file.id), base64ToBytes(file.dataBase64), {
          contentType: file.contentType ?? "application/octet-stream",
        });
      }
    }
    await this.persistence.replaceAll(files, this.namespace);
  }

  /** 文件总数，dashboard 概览用。 */
  count(): number {
    return this.persistence.countFiles(this.namespace);
  }
}

function rowToMetadata(row: StorageRow): FileMetadata {
  return {
    _id: row.id,
    _creationTime: Number(row.created_at),
    ...(row.content_type ? { contentType: row.content_type } : {}),
    sha256: row.sha256,
    size: Number(row.size),
  };
}
