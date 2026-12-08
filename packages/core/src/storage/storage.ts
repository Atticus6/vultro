import type { BlobStore } from "./blob-store.ts";

/**
 * ============================================================================
 * File storage (ctx.storage)
 * ============================================================================
 *
 * Convex's `ctx.storage` works as "get an upload URL, upload the file, then write the
 * storageId into the document". `@vultro/core/storage` abstracts that flow into a
 * platform-agnostic `Storage` interface with a default implementation,
 * `StorageService`:
 *
 * - **Metadata** is persisted by `StoragePersistence`: DO SQLite / D1 on Cloudflare,
 *   a native SQLite adapter on Bun / Node;
 * - **Bytes** are persisted by `BlobStore`: R2 by default on Cloudflare, local
 *   folders on Bun / Node; when unset, bytes fall back to the base64 copy in the
 *   metadata table;
 * - Upload tokens get their own table, single-use and expiring, so nobody can write
 *   files into a deployment;
 * - Download URLs default to the relative path `/_storage/file/<id>`, which a
 *   same-origin frontend can put straight into `<img src>`; with `deploymentUrl` set,
 *   they are absolute instead.
 *
 * Each runtime just passes a `StorageFactory` at startup (see `factory.ts`), and the
 * Runtime creates the matching `Storage` instance per namespace.
 */

/**
 * Minimal synchronous SQL interface used by the storage layer.
 *
 * It deliberately avoids depending on `@vultro/core`'s `SqlExecutor`, so the storage
 * package can be published and reused on its own; the two are structurally compatible
 * (DO SQLite, bun:sqlite and node:sqlite all work as-is).
 */
export type StorageSqlValue = string | number | null;

export interface StorageSql {
  exec<T = Record<string, unknown>>(sql: string, ...params: StorageSqlValue[]): T[];
  transactionSync?<T>(fn: () => T): T;
}

/** Max size of a single file (25MB). */
export const MAX_STORAGE_BYTES = 25 * 1024 * 1024;

/** Upload token TTL (1 hour). */
const UPLOAD_TOKEN_TTL_MS = 60 * 60 * 1000;

/** File metadata returned by `ctx.storage.getMetadata()` / the dashboard. */
export interface FileMetadata {
  _id: string;
  _creationTime: number;
  contentType?: string;
  sha256: string;
  size: number;
}

/** File list entry: metadata plus a directly accessible URL. */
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

/** File contents in a snapshot (base64). */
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
   * Synchronous SQL executor (DO SQLite / bun:sqlite / node:sqlite).
   *
   * Mutually exclusive with `persistence`: regular runtimes pass `sql` and let
   * `SqlStoragePersistence` read and write the metadata table directly; async backends
   * like D1 pass `persistence`, and `sql` is ignored.
   */
  sql?: StorageSql;
  /**
   * Custom metadata persistence; used by async backends such as D1 direct mode and
   * in-memory mirrors.
   *
   * When omitted, `sql` is required, otherwise file metadata cannot be saved.
   */
  persistence?: StoragePersistence;
  /**
   * Public address of the deployment, e.g. `https://play.example.workers.dev`.
   *
   * - When set, `getUrl` / `generateUploadUrl` return absolute URLs;
   * - When unset they return relative paths, which suits same-origin frontends and
   *   local development.
   */
  deploymentUrl?: string;
  /**
   * Worker route prefix (e.g. `"v1"` / `"/v1"`).
   *
   * Without `deploymentUrl`, `getUrl` / `generateUploadUrl` return
   * relative URLs like `/<prefix>/_storage/...`, so same-origin requests go through
   * the Worker's prefix-stripping logic first; otherwise `fetch("/_storage/upload")`
   * would 404.
   */
  prefix?: string;
  /** Component namespace; an empty string means the app. */
  namespace?: string;
  /**
   * Backend for file bytes. When set, metadata stays in SQLite / D1 but bytes are
   * dual-written here and reads prefer it; if the backend is down or the object is gone,
   * reads fall back to the SQLite base64 copy.
   *
   * Each platform uses a different implementation: R2 on Cloudflare, local disk or S3 on Bun.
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

/** Persistence row holding file metadata + contents. */
export interface StorageRowRecord extends StorageRow {
  data: string;
  namespace: string;
}

/**
 * Persistence backend for StorageService.
 *
 * The SQLite implementation executes SQL directly; D1 direct mode uses an in-memory
 * mirror plus async batch writes, so synchronous dashboard methods like `list` /
 * `getMetadata` don't need to become async.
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
 * High-level file storage interface (the full `ctx.storage` surface).
 *
 * The Runtime depends only on this interface, so Cloudflare's DO SQLite + R2, Bun / Node's
 * native SQLite + local folder, and any custom implementation are drop-in replacements.
 */
export interface Storage {
  /** Component namespace this instance belongs to; an empty string means the app. */
  readonly namespace: string;
  /** Whether an external bytes backend is configured (legacy dashboard field name). */
  readonly r2Enabled: boolean;
  /** Current bytes backend type (`r2` / `s3` / `local`); `false` when unconfigured. */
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

/** Default SQLite persistence; identical in behavior to the old StorageService. */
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
 * Pure JS base64 encoding.
 *
 * `String.fromCharCode(...bytes)` blows past the argument limit on larger files,
 * so it encodes in 32KB chunks; both Bun and Cloudflare Workers provide btoa.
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

/** Normalizes Blob / ArrayBuffer / Uint8Array into bytes, keeping a usable contentType. */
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

/** Computes SHA-256, used for dedupe/verification and metadata display. */
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * File storage service.
 *
 * The Runtime holds one instance and the HTTP layer (upload / download) and the dashboard
 * API share it, so files written through ctx.storage and files shown in the Dashboard are
 * the same data.
 */
export class StorageService implements Storage {
  private readonly deploymentUrl?: string;
  /** Route prefix for relative URLs (leading/trailing slashes stripped); empty means none. */
  private readonly routePrefix?: string;
  /** Component namespace; an empty string means the app. */
  readonly namespace: string;
  /** Bytes backend; when unconfigured, bytes live only in the SQLite base64 copy. */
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

  /** Loads metadata in D1 direct mode; a no-op in SQLite mode. */
  async load(): Promise<void> {
    await this.persistence.load?.();
  }

  /** Waits for async persistence (D1 mode) to complete. */
  async flush(): Promise<void> {
    await this.persistence.flush?.();
  }

  /**
   * Lets the Dashboard / ops scripts tell whether an external bytes backend is in use.
   *
   * The `r2Enabled` name is kept so existing dashboard fields don't break; it now
   * means "any BlobStore is configured", while `blobstore` returns the concrete type.
   */
  get r2Enabled(): boolean {
    return this.blobs !== undefined;
  }

  /** Current bytes backend type (`r2` / `s3` / `local`); `false` when unconfigured. */
  get blobstore(): string | false {
    return this.blobs?.kind ?? false;
  }

  /**
   * Logical object key: `<namespace>/objects/<id>`.
   *
   * **No prefix** — each BlobStore adds its own (the R2 / S3 prefix, the local disk
   * root dir). That way metadata can move between backends without rewriting keys.
   */
  private objectKey(storageId: string): string {
    const namespace = this.namespace ? `${this.namespace}/` : "";
    return `${namespace}objects/${storageId}`;
  }

  /**
   * Saves a file and returns its storageId.
   *
   * Callable from mutations / actions; queries are read-only (the Runtime rejects
   * writes at the context layer).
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

    // Write bytes first, then metadata; if SQL fails after the bytes land, clean up the
    // object to avoid orphans.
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

  /** Reads file bytes; prefers the bytes backend, falling back to SQLite when missing. */
  async get(storageId: string): Promise<Uint8Array | null> {
    if (this.blobs) {
      try {
        const object = await this.blobs.get(this.objectKey(storageId));
        if (object) return object.bytes;
      } catch {
        // Backend briefly unavailable: fall through to the local copy so the file stays
        // downloadable.
      }
    }
    const row = this.persistence.getFile(storageId, this.namespace);
    return row ? base64ToBytes(row.data) : null;
  }

  /** Reads metadata (does not load file contents). */
  getMetadata(storageId: string): FileMetadata | null {
    const row = this.persistence.getFile(storageId, this.namespace);
    return row ? rowToMetadata(row) : null;
  }

  /** Deletes a file; returns whether data was actually removed. */
  async delete(storageId: string): Promise<boolean> {
    const deleted = this.persistence.deleteFile(storageId, this.namespace);
    if (!deleted) return false;
    if (this.blobs) {
      await this.blobs.delete(this.objectKey(storageId)).catch(() => undefined);
    }
    return true;
  }

  /**
   * Builds the base address for storage URLs.
   *
   * - With `deploymentUrl`: absolute URLs (the adapter layer already prepends the prefix);
   * - Without it but with `prefix`: relative URLs like `/v1/_storage/...`, so requests hit
   *   the Worker's prefix routing;
   * - Neither: keep the plain relative path as before.
   */
  private withBase(path: string): string {
    if (this.deploymentUrl) return `${this.deploymentUrl}${path}`;
    if (this.routePrefix) return `/${this.routePrefix}${path}`;
    return path;
  }

  /** Builds a download URL; returns null when the file is missing (matching Convex). */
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
   * Generates a one-shot upload URL.
   *
   * Convex clients first call `ctx.storage.generateUploadUrl()` inside a mutation,
   * then `fetch(url, { method: "POST", body: file })`, and finally write the returned
   * storageId back into the document. A random token + expiry reproduces the same flow.
   */
  generateUploadUrl(): string {
    const token = crypto.randomUUID().replaceAll("-", "");
    const now = Date.now();
    this.persistence.insertUpload(token, now, now + UPLOAD_TOKEN_TTL_MS, this.namespace);
    // Sweep expired tokens along the way so they don't pile up.
    this.persistence.cleanExpiredUploads(now);

    const path = `/_storage/upload?token=${encodeURIComponent(token)}`;
    return this.withBase(path);
  }

  /**
   * Validates and consumes an upload token; returns the namespace it belongs to, or null.
   *
   * The parent Runtime uses that return value to route the token to the right
   * component's StorageService.
   */
  consumeUploadToken(token: string): string | null {
    const row = this.persistence.consumeUpload(token, Date.now());
    return row ? (row.namespace ?? "") : null;
  }

  /**
   * Handles `POST /_storage/upload?token=...`.
   *
   * Returns JSON `{ storageId }`, matching Convex's upload endpoint.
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
   * Writes file contents after the token has been consumed.
   *
   * When routing a token the Runtime consumes it first, then calls this method on the
   * target namespace.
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

  /** Handles `GET /_storage/file/<id>`. */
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

  /** File listing for the Dashboard. */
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

  /** Exports all file contents for deployment snapshots. */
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
   * Replaces all files from a snapshot.
   *
   * Like document restore, delete + insert run in one SQLite transaction, so a restore
   * can never stop halfway.
   */
  async replaceAll(files: StorageSnapshotFile[]): Promise<void> {
    // Write contents to the bytes backend first, then swap metadata wholesale, so
    // download URLs work right after restore.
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

  /** Total file count, for the dashboard overview. */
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
