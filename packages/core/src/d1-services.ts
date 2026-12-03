/**
 * ============================================================================
 * D1 直连模式下的内部服务
 * ============================================================================
 *
 * 文档存储已经通过 `D1CachedDocumentStore` 直连 D1；这里把 scheduler / cron
 * 也迁移到 D1，避免 D1 直接模式仍然依赖 DO SQLite。
 *
 * 这些服务和 `D1CachedDocumentStore` 使用相同策略：
 * - 启动时把内部表加载到内存；
 * - 同步方法继续给 Runtime / Dashboard 使用；
 * - 变更进入 D1 写队列，由 `flush()` 在 mutation / alarm 结束前统一等待。
 */

import { convexToJson, jsonToConvex } from "convex/values";
import type { D1DatabaseLike, D1PreparedStatementLike } from "./d1.ts";

/** 模块加载时捕获 UUID 生成器，避免 workflow 临时移除全局 crypto。 */
const capturedCrypto: Crypto | undefined = globalThis.crypto;
const randomUUID: () => string =
  typeof capturedCrypto?.randomUUID === "function"
    ? () => capturedCrypto.randomUUID()
    : () =>
        "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (char) => {
          const value = Math.floor(Math.random() * 16);
          return (char === "x" ? value : (value & 0x3) | 0x8).toString(16);
        });
import type {
  ScheduledJob,
  ScheduledJobKind,
  ScheduledJobListOptions,
  ScheduledJobListResult,
} from "./scheduler.ts";
import { computeNextRun, type CronJob, type CronSpec } from "./crons.ts";
import type { SnapshotPersistence, SnapshotSummary } from "./snapshots.ts";
import type {
  StoragePersistence,
  StorageRowRecord,
  StorageSnapshotFile,
} from "./storage.ts";

function jsonParse<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

/** 管理一个异步 D1 写队列；失败时抛给 flush()。 */
class D1WriteQueue {
  private pending: Promise<void> = Promise.resolve();

  constructor(private readonly database: D1DatabaseLike) {}

  async run(statement: D1PreparedStatementLike): Promise<void> {
    await statement.run();
  }

  enqueue(statements: D1PreparedStatementLike[], onError?: () => void): void {
    if (statements.length === 0) return;
    this.pending = this.pending
      .then(async () => {
        if (this.database.batch) {
          await this.database.batch(statements);
        } else {
          for (const statement of statements) await this.run(statement);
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

interface ScheduledJobRow {
  id: string;
  path: string;
  args_json: string;
  kind: string;
  run_at: number;
  state: string;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  error: string | null;
  attempts: number;
}

/** D1 计划任务存储；公开 API 与 SchedulerService 一致。 */
export class D1SchedulerService {
  private readonly jobs = new Map<string, ScheduledJob>();
  private readonly queue: D1WriteQueue;

  constructor(
    private readonly database: D1DatabaseLike,
    private readonly namespace = "",
  ) {
    this.queue = new D1WriteQueue(database);
  }

  async load(): Promise<void> {
    await this.database
      .prepare(
        `CREATE TABLE IF NOT EXISTS _vultro_scheduled_jobs (
           id TEXT PRIMARY KEY,
           path TEXT NOT NULL,
           args_json TEXT NOT NULL,
           kind TEXT NOT NULL,
           run_at REAL NOT NULL,
           state TEXT NOT NULL,
           created_at REAL NOT NULL,
           started_at REAL,
           finished_at REAL,
           error TEXT,
           attempts INTEGER NOT NULL DEFAULT 0,
           namespace TEXT NOT NULL DEFAULT ''
         )`,
      )
      .run();
    const rows = await this.database
      .prepare(`SELECT * FROM _vultro_scheduled_jobs WHERE namespace = ?`)
      .bind(this.namespace)
      .all<ScheduledJobRow>();
    this.jobs.clear();
    for (const row of rows.results ?? []) {
      this.jobs.set(row.id, this.rowToJob(row));
    }
  }

  async flush(): Promise<void> {
    await this.queue.flush();
  }

  private rowToJob(row: ScheduledJobRow): ScheduledJob {
    return {
      id: row.id,
      path: row.path,
      args: jsonToConvex(jsonParse(row.args_json, {})) as Record<string, unknown>,
      kind: row.kind === "action" ? "action" : "mutation",
      runAt: Number(row.run_at),
      state:
        row.state === "running" ||
        row.state === "success" ||
        row.state === "error" ||
        row.state === "cancelled"
          ? row.state
          : "pending",
      createdAt: Number(row.created_at),
      ...(row.started_at !== null ? { startedAt: Number(row.started_at) } : {}),
      ...(row.finished_at !== null ? { finishedAt: Number(row.finished_at) } : {}),
      ...(row.error ? { error: row.error } : {}),
      attempts: Number(row.attempts ?? 0),
    };
  }

  create(
    path: string,
    args: Record<string, unknown>,
    runAt: number,
    kind: ScheduledJobKind,
    id?: string,
  ): ScheduledJob {
    if (!Number.isFinite(runAt)) {
      throw new Error("Scheduled run time must be a finite timestamp");
    }
    return {
      id: id ?? `s_${randomUUID().replaceAll("-", "")}`,
      path,
      args,
      kind,
      runAt,
      state: "pending",
      createdAt: Date.now(),
      attempts: 0,
    };
  }

  insert(job: ScheduledJob): void {
    if (this.jobs.has(job.id)) return;
    this.jobs.set(job.id, { ...job, state: "pending", attempts: 0 });
    this.queue.enqueue(
      [
        this.database
          .prepare(
            `INSERT OR IGNORE INTO _vultro_scheduled_jobs
             (id, path, args_json, kind, run_at, state, created_at, attempts, namespace)
             VALUES (?, ?, ?, ?, ?, 'pending', ?, 0, ?)`,
          )
          .bind(
            job.id,
            job.path,
            JSON.stringify(convexToJson((job.args ?? {}) as never)),
            job.kind,
            job.runAt,
            job.createdAt,
            this.namespace,
          ),
      ],
      () => {
        const current = this.jobs.get(job.id);
        if (current?.state === "pending") this.jobs.delete(job.id);
      },
    );
  }

  cancel(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job || job.state !== "pending") return false;
    const finishedAt = Date.now();
    this.jobs.set(id, { ...job, state: "cancelled", finishedAt });
    this.queue.enqueue([
      this.database
        .prepare(
          `UPDATE _vultro_scheduled_jobs SET state = 'cancelled', finished_at = ?
           WHERE id = ? AND state = 'pending' AND namespace = ?`,
        )
        .bind(finishedAt, id, this.namespace),
    ]);
    return true;
  }

  remove(id: string): boolean {
    if (!this.jobs.delete(id)) return false;
    this.queue.enqueue([
      this.database
        .prepare(`DELETE FROM _vultro_scheduled_jobs WHERE id = ? AND namespace = ?`)
        .bind(id, this.namespace),
    ]);
    return true;
  }

  get(id: string): ScheduledJob | null {
    return this.jobs.get(id) ?? null;
  }

  listDue(now: number, limit = 10): ScheduledJob[] {
    return [...this.jobs.values()]
      .filter((job) => job.state === "pending" && job.runAt <= now)
      .sort(
        (a, b) =>
          a.runAt - b.runAt || a.createdAt - b.createdAt || a.id.localeCompare(b.id),
      )
      .slice(0, Math.max(1, Math.min(limit, 100)));
  }

  claim(id: string, now = Date.now()): boolean {
    const job = this.jobs.get(id);
    if (!job || job.state !== "pending") return false;
    const running: ScheduledJob = {
      ...job,
      state: "running",
      startedAt: now,
      attempts: job.attempts + 1,
    };
    this.jobs.set(id, running);
    this.queue.enqueue([
      this.database
        .prepare(
          `UPDATE _vultro_scheduled_jobs
           SET state = 'running', started_at = ?, attempts = attempts + 1
           WHERE id = ? AND state = 'pending' AND namespace = ?`,
        )
        .bind(now, id, this.namespace),
    ]);
    return true;
  }

  finish(id: string, state: "success" | "error", error?: string): void {
    const job = this.jobs.get(id);
    if (!job) return;
    const finishedAt = Date.now();
    this.jobs.set(id, {
      ...job,
      state,
      finishedAt,
      ...(error ? { error } : {}),
    });
    this.queue.enqueue([
      this.database
        .prepare(
          `UPDATE _vultro_scheduled_jobs
           SET state = ?, finished_at = ?, error = ?
           WHERE id = ? AND namespace = ?`,
        )
        .bind(state, finishedAt, error ?? null, id, this.namespace),
    ]);
  }

  list(options: ScheduledJobListOptions = {}): ScheduledJobListResult {
    let jobs = [...this.jobs.values()];
    if (options.state) jobs = jobs.filter((job) => job.state === options.state);
    jobs.sort(
      (a, b) =>
        b.runAt - a.runAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id),
    );
    const total = jobs.length;
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
    const offset = Math.max(0, options.offset ?? 0);
    return { jobs: jobs.slice(offset, offset + limit), total, limit, offset };
  }

  count(): number {
    return this.jobs.size;
  }

  nextPendingAt(): number | null {
    const next = [...this.jobs.values()]
      .filter((job) => job.state === "pending")
      .sort((a, b) => a.runAt - b.runAt)[0];
    return next ? next.runAt : null;
  }
}

interface CronRow {
  name: string;
  path: string;
  args_json: string;
  schedule_json: string;
  next_run: number;
  last_run: number | null;
  last_error: string | null;
}

/** D1 cron 存储；公开 API 与 CronService 一致。 */
export class D1CronService {
  private readonly crons = new Map<string, CronJob>();
  private readonly queue: D1WriteQueue;

  constructor(
    private readonly database: D1DatabaseLike,
    private readonly namespace = "",
  ) {
    this.queue = new D1WriteQueue(database);
  }

  async load(): Promise<void> {
    await this.database
      .prepare(
        `CREATE TABLE IF NOT EXISTS _vultro_crons (
           name TEXT PRIMARY KEY,
           path TEXT NOT NULL,
           args_json TEXT NOT NULL,
           schedule_json TEXT NOT NULL,
           next_run REAL NOT NULL,
           last_run REAL,
           last_error TEXT,
           namespace TEXT NOT NULL DEFAULT ''
         )`,
      )
      .run();
    const rows = await this.database
      .prepare(`SELECT * FROM _vultro_crons WHERE namespace = ?`)
      .bind(this.namespace)
      .all<CronRow>();
    // 不清空内存：Runtime 可能在 load 之前已经同步了 crons.ts 声明；
    // 这里只补充 D1 中已有、内存里还没有的记录。
    for (const row of rows.results ?? []) {
      if (this.crons.has(row.name)) continue;
      this.crons.set(row.name, {
        name: row.name,
        path: row.path,
        args: jsonParse(row.args_json, {}),
        schedule: jsonParse(row.schedule_json, { type: "interval", seconds: 60 }),
        nextRun: Number(row.next_run),
        ...(row.last_run !== null ? { lastRun: Number(row.last_run) } : {}),
        ...(row.last_error ? { lastError: row.last_error } : {}),
      });
    }
  }

  async flush(): Promise<void> {
    await this.queue.flush();
  }

  sync(specs: CronSpec[], now = Date.now()): void {
    const names = new Set(specs.map((spec) => spec.name));
    for (const spec of specs) {
      const argsJson = JSON.stringify(spec.args ?? {});
      const scheduleJson = JSON.stringify(spec.schedule);
      const previous = this.crons.get(spec.name);
      if (
        previous &&
        previous.path === spec.path &&
        JSON.stringify(previous.args) === argsJson &&
        JSON.stringify(previous.schedule) === scheduleJson
      ) {
        continue;
      }
      const nextRun = computeNextRun(spec.schedule, now);
      const job: CronJob = {
        name: spec.name,
        path: spec.path,
        args: spec.args ?? {},
        schedule: spec.schedule,
        nextRun,
        ...(previous?.lastRun !== undefined ? { lastRun: previous.lastRun } : {}),
      };
      this.crons.set(spec.name, job);
      this.queue.enqueue([
        this.database
          .prepare(
            `INSERT INTO _vultro_crons
             (name, path, args_json, schedule_json, next_run, last_run, last_error, namespace)
             VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
             ON CONFLICT(name) DO UPDATE SET
               path = excluded.path,
               args_json = excluded.args_json,
               schedule_json = excluded.schedule_json,
               next_run = excluded.next_run,
               last_error = NULL`,
          )
          .bind(
            spec.name,
            spec.path,
            argsJson,
            scheduleJson,
            nextRun,
            previous?.lastRun ?? null,
            this.namespace,
          ),
      ]);
    }
    for (const cron of [...this.crons.values()]) {
      if (!names.has(cron.name)) {
        this.crons.delete(cron.name);
        this.queue.enqueue([
          this.database
            .prepare(`DELETE FROM _vultro_crons WHERE name = ? AND namespace = ?`)
            .bind(cron.name, this.namespace),
        ]);
      }
    }
  }

  list(): CronJob[] {
    return [...this.crons.values()].sort(
      (a, b) => a.nextRun - b.nextRun || a.name.localeCompare(b.name),
    );
  }

  listDue(now: number, limit = 10): CronJob[] {
    return this.list()
      .filter((cron) => cron.nextRun <= now)
      .slice(0, Math.max(1, Math.min(limit, 100)));
  }

  finish(job: CronJob, now = Date.now(), error?: string): number {
    const nextRun = computeNextRun(job.schedule, Math.max(now, job.nextRun + 1));
    this.crons.set(job.name, {
      ...job,
      nextRun,
      lastRun: now,
      ...(error ? { lastError: error } : { lastError: undefined }),
    });
    const updated = this.crons.get(job.name)!;
    if (!error) delete updated.lastError;
    this.queue.enqueue([
      this.database
        .prepare(
          `UPDATE _vultro_crons SET last_run = ?, last_error = ?, next_run = ?
           WHERE name = ? AND namespace = ?`,
        )
        .bind(now, error ?? null, nextRun, job.name, this.namespace),
    ]);
    return nextRun;
  }

  nextRun(): number | null {
    return this.list()[0]?.nextRun ?? null;
  }
}

/** D1 快照存储；公开 API 与 SnapshotPersistence 一致。 */
export class D1SnapshotPersistence implements SnapshotPersistence {
  private readonly summaries = new Map<string, SnapshotSummary>();
  private readonly data = new Map<string, string>();
  private readonly queue: D1WriteQueue;

  constructor(private readonly database: D1DatabaseLike) {
    this.queue = new D1WriteQueue(database);
  }

  initialize(): void {}

  async load(): Promise<void> {
    await this.database
      .prepare(
        `CREATE TABLE IF NOT EXISTS _vultro_snapshots (
           id TEXT PRIMARY KEY,
           label TEXT NOT NULL,
           created_at REAL NOT NULL,
           deployment_version REAL NOT NULL,
           document_count INTEGER NOT NULL,
           file_count INTEGER NOT NULL,
           size INTEGER NOT NULL,
           data TEXT NOT NULL
         )`,
      )
      .run();
    const rows = await this.database.prepare(`SELECT * FROM _vultro_snapshots`).all<{
      id: string;
      label: string;
      created_at: number;
      deployment_version: number;
      document_count: number;
      file_count: number;
      size: number;
      data: string;
    }>();
    this.summaries.clear();
    this.data.clear();
    for (const row of rows.results ?? []) {
      this.summaries.set(row.id, {
        id: row.id,
        label: row.label,
        createdAt: Number(row.created_at),
        deploymentVersion: Number(row.deployment_version),
        documentCount: Number(row.document_count),
        fileCount: Number(row.file_count),
        size: Number(row.size),
      });
      this.data.set(row.id, row.data);
    }
  }

  async flush(): Promise<void> {
    await this.queue.flush();
  }

  insert(summary: SnapshotSummary, data: string): void {
    this.summaries.set(summary.id, summary);
    this.data.set(summary.id, data);
    this.queue.enqueue([
      this.database
        .prepare(
          `INSERT INTO _vultro_snapshots
           (id, label, created_at, deployment_version, document_count, file_count, size, data)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          summary.id,
          summary.label,
          summary.createdAt,
          summary.deploymentVersion,
          summary.documentCount,
          summary.fileCount,
          summary.size,
          data,
        ),
    ]);
  }

  list(): SnapshotSummary[] {
    return [...this.summaries.values()].sort(
      (a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id),
    );
  }

  getData(id: string): string | null {
    return this.data.get(id) ?? null;
  }

  remove(id: string): boolean {
    if (!this.summaries.delete(id)) return false;
    this.data.delete(id);
    this.queue.enqueue([
      this.database.prepare(`DELETE FROM _vultro_snapshots WHERE id = ?`).bind(id),
    ]);
    return true;
  }

  prune(max: number): void {
    for (const summary of this.list().slice(max)) this.remove(summary.id);
  }
}

/** D1 文件元数据持久化；内容仍由 StorageService 写 D1/R2。 */
export class D1StoragePersistence implements StoragePersistence {
  private readonly files = new Map<string, StorageRowRecord>();
  private readonly uploads = new Map<
    string,
    { createdAt: number; expiresAt: number; namespace: string }
  >();
  private readonly queue: D1WriteQueue;

  constructor(
    private readonly database: D1DatabaseLike,
    private readonly namespace = "",
  ) {
    this.queue = new D1WriteQueue(database);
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
    const statements: D1PreparedStatementLike[] = [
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
