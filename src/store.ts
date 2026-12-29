/**
 * ============================================================================
 * 文档存储（SQLite 方言，跑在 db0 之上）
 * ============================================================================
 *
 * 存储层只依赖一个极小的异步 SQL 接口（`SqlDatabase`），Nitro 里由
 * `useDatabase()`（db0）提供，测试里可以直接塞一个内存 SQLite。
 * 因此「跑在哪个平台」完全由 Nitro 的 database connector 决定，本文件
 * 不出现任何平台判断。
 *
 * 物理结构（两张表）：
 *
 * ```sql
 * _convex_documents(table_name, doc_id, creation_time, data) -- data 是文档 JSON
 * _convex_meta(key, value)                                   -- 这里只存 version
 * ```
 *
 * 文档形如 `{ _id, _creationTime, ...fields }`，与 Convex 一致。
 * 查询暂时在内存里过滤 / 排序（按表扫描），索引定义只用于校验查询形状；
 * 数据量变大后可以把过滤条件下推到 SQL 的 json_extract，接口不用变。
 */

import { randomBytes } from "node:crypto";
import { convexToJson, jsonToConvex } from "./values.ts";
import type { SchemaInfo } from "./schema.ts";

/** 绑定参数后的 SQL 语句；与 db0 的 `Statement` 结构兼容。 */
export interface SqlStatement {
  bind(...values: unknown[]): SqlStatement;
  all<T = Record<string, unknown>>(): Promise<T[]>;
  get<T = Record<string, unknown>>(): Promise<T | undefined | null>;
  run(): Promise<unknown>;
}

/** 异步 SQL 数据库；db0 的 `Database` 结构上满足这个接口。 */
export interface SqlDatabase {
  readonly dialect: string;
  readonly storageBytes?: number;
  readonly capabilities?: { transactions?: boolean };
  prepare(sql: string): SqlStatement;
  exec(sql: string): Promise<unknown>;
  /**
   * 同步执行一条 SQL（Durable Object 的 `storage.sql` 是同步 API）。
   *
   * 提供时 `commit` 会走同步事务路径：DO SQLite 不允许多个 `await` 之间的
   * 语句保持原子性，必须用 `transactionSync` + 同步 `exec` 包住整笔提交。
   */
  execSync?<T = Record<string, unknown>>(
    sql: string,
    ...params: unknown[]
  ): T[];
  /** Durable Object `storage.transactionSync`；与 `execSync` 一起使用。 */
  transactionSync?<T>(fn: () => T): T;
}

/** 与文档提交放在同一个事务里执行的附加语句（例如定时任务）。 */
export interface CommitStatement {
  sql: string;
  params?: unknown[];
}

/** 文档类型；`_id` 与 `_creationTime` 由存储层维护。 */
export interface ConvexDocument {
  _id: string;
  _creationTime: number;
  [field: string]: unknown;
}

/** 一次提交中的写操作（已序列化，避免提交时再碰到用户对象）。 */
export type WriteOperation =
  | {
      kind: "insert" | "replace";
      table: string;
      id: string;
      creationTime: number;
      data: string;
    }
  | { kind: "delete"; table: string; id: string };

const DOCUMENTS_TABLE = "_convex_documents";
const META_TABLE = "_convex_meta";

/** 随机文档 ID；Convex 客户端只把它当不透明字符串。 */
export function createDocumentId(): string {
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
  const bytes = randomBytes(20);
  let id = "";
  for (const byte of bytes) id += alphabet[byte % alphabet.length];
  return id;
}

/** 文档存储。 */
export class DocumentStore {
  private readonly db: SqlDatabase;
  /**
   * 允许访问的物理表名。
   *
   * 根应用是 schema 里的表名；组件注册时加上 `<组件前缀>/`。表名检查放在
   * 这里而不是只查 schema，是因为组件的物理表名不属于根 schema。
   */
  private readonly tables = new Set<string>();

  constructor(db: SqlDatabase, schema: SchemaInfo) {
    this.db = db;
    for (const name of schema.tables.keys()) this.tables.add(name);
  }

  /** 注册一个命名空间的 schema（根应用 / 组件）。 */
  registerSchema(schema: SchemaInfo, namespace = ""): void {
    const prefix = namespace.replace(/^\/+|\/+$/g, "");
    for (const name of schema.tables.keys()) {
      this.tables.add(prefix ? `${prefix}/${name}` : name);
    }
  }

  /** 建表（幂等），启动时调用一次。 */
  async initialize(): Promise<void> {
    await this.db.exec(
      `CREATE TABLE IF NOT EXISTS ${DOCUMENTS_TABLE} (
         table_name TEXT NOT NULL,
         doc_id TEXT NOT NULL,
         creation_time INTEGER NOT NULL,
         data TEXT NOT NULL,
         PRIMARY KEY (table_name, doc_id)
       )`,
    );
    await this.db.exec(
      `CREATE INDEX IF NOT EXISTS ${DOCUMENTS_TABLE}_by_id
         ON ${DOCUMENTS_TABLE} (doc_id)`,
    );
    await this.db.exec(
      `CREATE TABLE IF NOT EXISTS ${META_TABLE} (
         key TEXT PRIMARY KEY,
         value TEXT NOT NULL
       )`,
    );
  }

  /** 读取当前提交版本；没有记录时为 0。 */
  async readVersion(): Promise<number> {
    const row = await this.db
      .prepare(`SELECT value FROM ${META_TABLE} WHERE key = ?`)
      .bind("version")
      .get<{ value: string }>();
    const version = row ? Number(row.value) : 0;
    return Number.isFinite(version) && version > 0 ? version : 0;
  }

  /** 扫描整张表，返回按 `_creationTime` 升序排列的文档。 */
  async scan(table: string): Promise<ConvexDocument[]> {
    // 表名必须在已注册的 schema 中，防止拼写错误静默返回空结果。
    if (!this.tables.has(table)) {
      const known = [...this.tables].sort();
      throw new Error(
        `Table "${table}" is not defined in the schema` +
          (known.length > 0 ? ` (known tables: ${known.join(", ")})` : ""),
      );
    }
    const rows = await this.db
      .prepare(
        `SELECT data FROM ${DOCUMENTS_TABLE} WHERE table_name = ? ORDER BY creation_time, doc_id`,
      )
      .bind(table)
      .all<{ data: string }>();
    return rows.map(
      (row) => jsonToConvex(JSON.parse(row.data)) as ConvexDocument,
    );
  }

  /** 读取单个文档。 */
  async get(table: string, id: string): Promise<ConvexDocument | null> {
    const row = await this.db
      .prepare(
        `SELECT data FROM ${DOCUMENTS_TABLE} WHERE table_name = ? AND doc_id = ?`,
      )
      .bind(table, id)
      .get<{ data: string }>();
    return row ? (jsonToConvex(JSON.parse(row.data)) as ConvexDocument) : null;
  }

  /**
   * 通过文档 ID 反查所属表。
   *
   * `ctx.db.get(id)` 只拿得到 ID，没有表名，因此需要这一次索引查询。
   */
  async findTable(id: string): Promise<string | null> {
    const row = await this.db
      .prepare(
        `SELECT table_name FROM ${DOCUMENTS_TABLE} WHERE doc_id = ? LIMIT 1`,
      )
      .bind(id)
      .get<{ table_name: string }>();
    return row ? row.table_name : null;
  }

  /** SQLite 同步查表供 SDK 的同步 normalizeId 使用。 */
  findTableSync(id: string): string | null {
    const rows = this.db.execSync?.<{ table_name: string }>(
      `SELECT table_name FROM ${DOCUMENTS_TABLE} WHERE doc_id = ? LIMIT 1`,
      id,
    );
    return rows?.[0]?.table_name ?? null;
  }

  /**
   * 提交一次事务。
   *
   * 本地 SQLite 支持事务，用 `BEGIN IMMEDIATE` 包住「写文档 + 写版本」，
   * 失败时回滚；D1 等不支持交互式事务的驱动退化为顺序执行（每条语句仍是
   * 原子的），此时由引擎的单写者队列来避免并发写。
   */
  async commit(
    operations: WriteOperation[],
    version: number,
    statements: CommitStatement[] = [],
  ): Promise<void> {
    // 仅在提交边界替换 SDK 的时间戳占位，保留事务内的占位语义。
    const stamp = convexToJson(BigInt(version) * 1_000_000n);
    const committed = (data: string): string =>
      data.includes('"$commitTs"')
        ? JSON.stringify(
            JSON.parse(data, (_key, value) =>
              value &&
              typeof value === "object" &&
              Object.keys(value).length === 1 &&
              value.$commitTs === null
                ? stamp
                : value,
            ),
          )
        : data;
    // Durable Object：SQLite 是同步 API，用 transactionSync 包住整笔提交，
    // 避免语句之间的 `await` 让其它请求看到中间状态。
    if (this.db.execSync && this.db.transactionSync) {
      this.db.transactionSync(() => {
        for (const operation of operations) {
          if (operation.kind === "delete") {
            this.db.execSync!(
              `DELETE FROM ${DOCUMENTS_TABLE} WHERE table_name = ? AND doc_id = ?`,
              operation.table,
              operation.id,
            );
          } else {
            this.db.execSync!(
              `INSERT INTO ${DOCUMENTS_TABLE} (table_name, doc_id, creation_time, data)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(table_name, doc_id) DO UPDATE SET
                 creation_time = excluded.creation_time,
                 data = excluded.data`,
              operation.table,
              operation.id,
              operation.creationTime,
              committed(operation.data),
            );
          }
        }
        // 定时任务与文档 / 版本在同一事务里提交，mutation 失败时一起回滚。
        for (const statement of statements) {
          this.db.execSync!(statement.sql, ...(statement.params ?? []));
        }
        this.db.execSync!(
          `INSERT INTO ${META_TABLE} (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          "version",
          String(version),
        );
      });
      return;
    }

    const transactional =
      (this.db.dialect === "sqlite" || this.db.dialect === "libsql") &&
      this.db.capabilities?.transactions !== false;
    if (transactional) await this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const operation of operations) {
        if (operation.kind === "delete") {
          await this.db
            .prepare(
              `DELETE FROM ${DOCUMENTS_TABLE} WHERE table_name = ? AND doc_id = ?`,
            )
            .bind(operation.table, operation.id)
            .run();
        } else {
          await this.db
            .prepare(
              `INSERT INTO ${DOCUMENTS_TABLE} (table_name, doc_id, creation_time, data)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(table_name, doc_id) DO UPDATE SET
                 creation_time = excluded.creation_time,
                 data = excluded.data`,
            )
            .bind(
              operation.table,
              operation.id,
              operation.creationTime,
              committed(operation.data),
            )
            .run();
        }
      }
      // 定时任务与文档 / 版本在同一事务里提交。
      for (const statement of statements) {
        await this.db
          .prepare(statement.sql)
          .bind(...(statement.params ?? []))
          .run();
      }
      await this.db
        .prepare(
          `INSERT INTO ${META_TABLE} (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .bind("version", String(version))
        .run();
      if (transactional) await this.db.exec("COMMIT");
    } catch (error) {
      if (transactional) {
        // 回滚失败只会让错误信息更难看，用原始错误上报即可。
        try {
          await this.db.exec("ROLLBACK");
        } catch {
          // ignore
        }
      }
      throw error;
    }
  }
}
