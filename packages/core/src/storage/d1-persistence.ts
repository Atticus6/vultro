import type { StorageD1DatabaseLike, StorageD1PreparedStatementLike } from "./d1.ts";
import type {
  StoragePersistence,
  StorageRowRecord,
  StorageSnapshotFile,
} from "./storage.ts";

/**
 * ============================================================================
 * D1 / 异步 SQL 的文件元数据持久化
 * ============================================================================
 *
 * Bun / Node 的本地运行时把原生 SQLite 适配成 `StorageD1DatabaseLike` 后走
 * 这条路径；Cloudflare 的 D1 直连模式也复用它。同步方法继续服务 Runtime /
 * Dashboard，真正的 SQL 写入进入队列，由 `flush()` 在 mutation / alarm 结束
 * 前统一等待。
 */

/** 管理一个异步 D1 写队列；失败时抛给 `flush()`。 */
class StorageWriteQueue {
  private pending: Promise<void> = Promise.resolve();
  private readonly database: StorageD1DatabaseLike;

  constructor(database: StorageD1DatabaseLike) {
    this.database = database;
  }

  enqueue(statements: StorageD1PreparedStatementLike[], onError?: () => void): void {
    if (statements.length === 0) return;
    this.pending = this.pending
      .then(async () => {
        if (this.database.batch) {
          await this.database.batch(statements);
        } else {
          for (const statement of statements) await statement.run();
        }
      })
      .catch((error) => {
        // 让调用方清除「已入队但未持久化」的内存状态，便于同 id 重试。
        onError?.();
        throw error;
      });
  }

  async flush(): Promise<void> {
    try {
      await this.pending;
    } finally {
      this.pending = Promise.resolve();
    }
  }
}

/** D1 文件元数据持久化；内容仍由 StorageService 写 D1/R2。 */
export class D1StoragePersistence implements StoragePersistence {
  private readonly files = new Map<string, StorageRowRecord>();
  private readonly uploads = new Map<
    string,
    { createdAt: number; expiresAt: number; namespace: string }
  >();
  private readonly queue: StorageWriteQueue;
  private readonly database: StorageD1DatabaseLike;
  private readonly namespace: string;

  constructor(database: StorageD1DatabaseLike, namespace = "") {
    this.database = database;
    this.namespace = namespace;
    this.queue = new StorageWriteQueue(database);
  }

  initialize(): void {}

  async load(): Promise<void> {
    await this.database
      .prepare(
        `CREATE TABLE IF NOT EXISTS _vultro_storage_files (
           id TEXT PRIMARY KEY,
           sha256 TEXT NOT NULL,
           size INTEGER NOT NULL,
           content_type TEXT,
           created_at REAL NOT NULL,
           data TEXT NOT NULL,
           namespace TEXT NOT NULL DEFAULT ''
         )`,
      )
      .run();
    await this.database
      .prepare(
        `CREATE TABLE IF NOT EXISTS _vultro_storage_uploads (
           token TEXT PRIMARY KEY,
           created_at REAL NOT NULL,
           expires_at REAL NOT NULL,
           namespace TEXT NOT NULL DEFAULT ''
         )`,
      )
      .run();
    const files = await this.database
      .prepare(`SELECT * FROM _vultro_storage_files WHERE namespace = ?`)
      .bind(this.namespace)
      .all<StorageRowRecord>();
    this.files.clear();
    for (const row of files.results ?? []) {
      this.files.set(row.id, { ...row, namespace: row.namespace ?? this.namespace });
    }
    const uploads = await this.database
      .prepare(`SELECT * FROM _vultro_storage_uploads WHERE namespace = ?`)
      .bind(this.namespace)
      .all<{
        token: string;
        created_at: number;
        expires_at: number;
        namespace: string;
      }>();
    this.uploads.clear();
    for (const row of uploads.results ?? []) {
      this.uploads.set(row.token, {
        createdAt: Number(row.created_at),
        expiresAt: Number(row.expires_at),
        namespace: row.namespace ?? this.namespace,
      });
    }
  }

  async flush(): Promise<void> {
    await this.queue.flush();
  }

  insertFile(row: StorageRowRecord): void {
    this.files.set(row.id, { ...row, namespace: this.namespace });
    this.queue.enqueue([
      this.database
        .prepare(
          `INSERT INTO _vultro_storage_files
           (id, sha256, size, content_type, created_at, data, namespace)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             sha256 = excluded.sha256,
             size = excluded.size,
             content_type = excluded.content_type,
             created_at = excluded.created_at,
             data = excluded.data,
             namespace = excluded.namespace`,
        )
        .bind(
          row.id,
          row.sha256,
          row.size,
          row.content_type,
          row.created_at,
          row.data,
          this.namespace,
        ),
    ]);
  }

  getFile(id: string, namespace: string): StorageRowRecord | undefined {
    const row = this.files.get(id);
    return row && row.namespace === namespace ? row : undefined;
  }

  listFiles(namespace: string, limit: number, offset: number): StorageRowRecord[] {
    return [...this.files.values()]
      .filter((row) => row.namespace === namespace)
      .sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id))
      .slice(offset, offset + limit);
  }

  countFiles(namespace: string): number {
    return [...this.files.values()].filter((row) => row.namespace === namespace).length;
  }

  deleteFile(id: string, namespace: string): boolean {
    const row = this.files.get(id);
    if (!row || row.namespace !== namespace) return false;
    this.files.delete(id);
    this.queue.enqueue([
      this.database
        .prepare(`DELETE FROM _vultro_storage_files WHERE id = ? AND namespace = ?`)
        .bind(id, namespace),
    ]);
    return true;
  }

  allFiles(namespace: string): StorageRowRecord[] {
    return [...this.files.values()]
      .filter((row) => row.namespace === namespace)
      .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
  }

  replaceAll(files: StorageSnapshotFile[], namespace: string): void {
    for (const row of [...this.files.values()]) {
      if (row.namespace === namespace) this.files.delete(row.id);
    }
    const statements: StorageD1PreparedStatementLike[] = [
      this.database
        .prepare(`DELETE FROM _vultro_storage_files WHERE namespace = ?`)
        .bind(namespace),
    ];
    for (const file of files) {
      this.files.set(file.id, {
        id: file.id,
        sha256: file.sha256,
        size: file.size,
        content_type: file.contentType ?? null,
        created_at: file.createdAt,
        data: file.dataBase64,
        namespace,
      });
      statements.push(
        this.database
          .prepare(
            `INSERT INTO _vultro_storage_files
             (id, sha256, size, content_type, created_at, data, namespace)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            file.id,
            file.sha256,
            file.size,
            file.contentType ?? null,
            file.createdAt,
            file.dataBase64,
            namespace,
          ),
      );
    }
    this.queue.enqueue(statements);
  }

  insertUpload(
    token: string,
    createdAt: number,
    expiresAt: number,
    namespace: string,
  ): void {
    this.uploads.set(token, { createdAt, expiresAt, namespace });
    this.queue.enqueue([
      this.database
        .prepare(
          `INSERT INTO _vultro_storage_uploads
           (token, created_at, expires_at, namespace) VALUES (?, ?, ?, ?)`,
        )
        .bind(token, createdAt, expiresAt, namespace),
    ]);
  }

  cleanExpiredUploads(now: number): void {
    for (const [token, upload] of [...this.uploads]) {
      if (upload.expiresAt < now) {
        this.uploads.delete(token);
        this.queue.enqueue([
          this.database
            .prepare(`DELETE FROM _vultro_storage_uploads WHERE token = ?`)
            .bind(token),
        ]);
      }
    }
  }

  consumeUpload(token: string, now: number): { token: string; namespace: string } | null {
    const upload = this.uploads.get(token);
    if (!upload || upload.expiresAt < now) return null;
    this.uploads.delete(token);
    this.queue.enqueue([
      this.database
        .prepare(`DELETE FROM _vultro_storage_uploads WHERE token = ?`)
        .bind(token),
    ]);
    return { token, namespace: upload.namespace };
  }
}
