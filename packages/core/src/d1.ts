import type { DeploymentSnapshot } from "./snapshots.ts";
import type { Doc, HistoryEntry, PendingWrite } from "./database.ts";
import type {
  IndexInfo,
  SchemaInfo,
  SearchIndexInfo,
  TableInfo,
  VectorIndexInfo,
} from "./schema.ts";
import { searchEntryFor, searchTokenPrefixUpperBound } from "./search.ts";
import { decodeVector, documentVector, encodeVector, vectorBytes } from "./vector.ts";
import { convexToJson, jsonToConvex } from "./values.ts";

/**
 * ============================================================================
 * D1 持久化后端
 * ============================================================================
 *
 * Cloudflare D1 是异步 SQL API，而 Vultro 的 DocumentStore 目前是同步的
 * DO SQLite 事务引擎。为了让生产部署拥有 D1 的跨实例 / 跨区域持久化能力，
 * 这里采用「D1 作为 deployment 系统记录，DO SQLite 作为事务缓存」的模式：
 *
 * - 每次提交后异步把完整 deployment 快照写入 D1；
 * - DO 冷启动时如果本地 SQLite 是空的，就从 D1 恢复；
 * - 快照与 History 页使用同一套格式，恢复仍然经过真实事务和 schema 校验。
 *
 * 这样不需要把整个查询引擎改成异步，又能在 DO 被驱逐 / 重建时从 D1 恢复。
 * 后续如果要把 DocumentStore 完全改成异步，可以替换这一层的同步缓存，
 * 但 `D1DeploymentStore` 的持久化格式和恢复逻辑可以保持不变。
 */

export interface D1ResultLike<T = unknown> {
  results?: T[];
  success?: boolean;
  meta?: unknown;
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>;
  run(): Promise<unknown>;
}

export interface D1DatabaseLike {
  prepare(sql: string): D1PreparedStatementLike;
  exec?(sql: string): Promise<unknown>;
  batch?(statements: D1PreparedStatementLike[]): Promise<unknown>;
}

export interface D1DeploymentSummary {
  id: string;
  version: number;
  updatedAt: number;
  size: number;
}

interface D1DeploymentRow {
  id: string;
  version: number;
  updated_at: number;
  data: string;
}

/** D1 中的 deployment 快照表；同一把 key 只保留最新一份。 */
const TABLE = "_vultro_deployment_state";

/**
 * 把 deployment 快照读写到 D1。
 *
 * `key` 用于同一 D1 数据库承载多个 deployment 的情况；play 默认使用
 * `global`，与 DO 实例名一致。
 */
export class D1DeploymentStore {
  constructor(
    private readonly database: D1DatabaseLike,
    private readonly key = "global",
  ) {}

  /** 建表是幂等的；每次启动都可以安全调用。 */
  async initialize(): Promise<void> {
    await this.database
      .prepare(
        `CREATE TABLE IF NOT EXISTS ${TABLE} (
           id TEXT PRIMARY KEY,
           version REAL NOT NULL,
           updated_at REAL NOT NULL,
           data TEXT NOT NULL
         )`,
      )
      .run();
  }

  /** 写入 / 覆盖当前 deployment 快照。 */
  async save(snapshot: DeploymentSnapshot): Promise<D1DeploymentSummary> {
    const data = JSON.stringify(snapshot);
    const updatedAt = Date.now();
    await this.database
      .prepare(
        `INSERT INTO ${TABLE} (id, version, updated_at, data)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           version = excluded.version,
           updated_at = excluded.updated_at,
           data = excluded.data`,
      )
      .bind(this.key, snapshot.deploymentVersion, updatedAt, data)
      .run();
    return {
      id: this.key,
      version: snapshot.deploymentVersion,
      updatedAt,
      size: new TextEncoder().encode(data).byteLength,
    };
  }

  /** 读取最新快照；没有记录时返回 null。 */
  async load(): Promise<DeploymentSnapshot | null> {
    const row = await this.database
      .prepare(`SELECT id, version, updated_at, data FROM ${TABLE} WHERE id = ?`)
      .bind(this.key)
      .first<D1DeploymentRow>();
    if (!row) return null;
    return JSON.parse(row.data) as DeploymentSnapshot;
  }

  /** 只读取版本 / 大小等摘要，Dashboard 状态页使用。 */
  async summary(): Promise<D1DeploymentSummary | null> {
    const row = await this.database
      .prepare(`SELECT id, version, updated_at, data FROM ${TABLE} WHERE id = ?`)
      .bind(this.key)
      .first<D1DeploymentRow>();
    if (!row) return null;
    return {
      id: row.id,
      version: Number(row.version),
      updatedAt: Number(row.updated_at),
      size: new TextEncoder().encode(row.data).byteLength,
    };
  }
}

/**
 * ============================================================================
 * D1 直连文档存储（内存读缓存 + 异步 D1 写入）
 * ============================================================================
 *
 * 真正的 Cloudflare D1 API 是异步的，而现有事务 / QueryBuilder 引擎是同步的。
 * 为了在不重写整个查询引擎的前提下让 Runtime 直接以 D1 为持久化后端，这里
 * 采用：
 *
 * - 用户 query / mutation 使用 `D1AsyncTransaction` + `D1AsyncQueryBuilder`
 *   直接异步读写 D1（见 d1-query.ts）；
 * - 这里的内存 Map 只是 Dashboard 的同步只读 mirror，不参与用户查询执行；
 * - 写入时同时更新 mirror 并批量发送到 D1；
 * - 写入失败时回滚 mirror，并让 mutation 抛错，保证不会返回未落库的结果。
 *
 * 这不是“把 DocumentStore 所有方法改成 async”，但数据不再经 DO SQLite
 * 中转：D1 就是文档系统记录，DO 只负责事务串行化。对中小型 deployment
 * 可以直接使用；超大数据集应改用完整的异步分页引擎。
 */

/**
 * D1 文档存储实现位于 `@vultro/docstore-d1`；core 只保留 deployment 快照
 * 持久化与结构类型，并在这里重新导出，保持已有调用方兼容。
 */
export { AsyncCachedDocumentStore } from "./async-cached-store.ts";
