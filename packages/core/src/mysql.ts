/**
 * ============================================================================
 * Hyperdrive / MySQL 文档存储适配器
 * ============================================================================
 *
 * MySQL 与 SQLite / Postgres 的方言差异：
 *
 * - 占位符仍然是 `?`，不需要改写；
 * - `INTEGER PRIMARY KEY AUTOINCREMENT` → `BIGINT AUTO_INCREMENT PRIMARY KEY`；
 * - `REAL` → `DOUBLE`；
 * - `INSERT OR REPLACE` → `REPLACE INTO`；
 * - `INSERT OR IGNORE` → `INSERT IGNORE`；
 * - `INSERT ... ON CONFLICT ... DO UPDATE` → `REPLACE INTO`（D1Cached 的
 *   upsert 都带完整行数据，因此整行替换语义等价）；
 * - `CREATE INDEX IF NOT EXISTS` 在 MySQL 上不通用，去掉 `IF NOT EXISTS`
 *   并容忍重复索引错误。
 */

import type { D1DatabaseLike, D1PreparedStatementLike, D1ResultLike } from "./d1.ts";
import { D1CachedDocumentStore } from "./d1.ts";
import type { SchemaInfo } from "./schema.ts";

/** MySQL client 最小接口；兼容 mysql2/promise 的 tuple 返回。 */
export interface MysqlClientLike {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ):
    | Promise<{ rows?: T[]; affectedRows?: number; insertId?: number }>
    | Promise<[T[], unknown]>;
  transaction?<T>(callback: (client: MysqlClientLike) => Promise<T>): Promise<T>;
}

/** 把 SQLite 风格 SQL 转成 MySQL 可执行 SQL。 */
export function translateMysqlSql(text: string): string {
  let sql = text
    // `window` 是 MySQL 8 的保留字；core 的 usage limits DDL 用双引号
    // 保持 SQLite / Postgres 兼容，MySQL 需要换成反引号。
    .replace(/"window"/g, "`window`")
    .replace(
      /INTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT/gi,
      "BIGINT AUTO_INCREMENT PRIMARY KEY",
    )
    // SQLite 的 INTEGER 是 64 位；MySQL 的 INT 是 32 位，epoch millis 会溢出。
    .replace(/\bINTEGER\b/g, "BIGINT")
    .replace(/\bREAL\b/g, "DOUBLE")
    .replace(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS/gi, "CREATE INDEX");

  // D1Cached 的整行 upsert 都可以改成 MySQL REPLACE。
  sql = sql.replace(
    /\bINSERT\s+INTO\b([\s\S]*?)\s+ON\s+CONFLICT\s*\([^)]*\)\s+DO\s+UPDATE\s+SET[\s\S]*$/i,
    "REPLACE INTO$1",
  );
  sql = sql.replace(/^\s*INSERT\s+OR\s+REPLACE\s+INTO/i, "REPLACE INTO");
  sql = sql.replace(/^\s*INSERT\s+OR\s+IGNORE\s+INTO/i, "INSERT IGNORE INTO");
  return sql;
}

function isDuplicateIndexError(error: unknown): boolean {
  const value = error as { code?: string; errno?: number; message?: string };
  return (
    value?.code === "ER_DUP_KEYNAME" ||
    value?.errno === 1061 ||
    /Duplicate key name/i.test(value?.message ?? "")
  );
}

function normalizeResult<T>(result: unknown): {
  rows: T[];
  affectedRows?: number;
  insertId?: number;
} {
  if (Array.isArray(result) && Array.isArray(result[0])) {
    return { rows: result[0] as T[] };
  }
  const value = result as {
    rows?: T[];
    affectedRows?: number;
    insertId?: number;
  };
  return {
    rows: value?.rows ?? [],
    affectedRows: value?.affectedRows,
    insertId: value?.insertId,
  };
}

class MysqlPreparedStatement implements D1PreparedStatementLike {
  constructor(
    private readonly database: MysqlD1Database,
    private readonly sql: string,
    private readonly params: unknown[] = [],
  ) {}

  bind(...values: unknown[]): D1PreparedStatementLike {
    return new MysqlPreparedStatement(this.database, this.sql, values);
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const result = await this.database.query<T>(this.sql, this.params);
    return result.rows[0] ?? null;
  }

  async all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
    const result = await this.database.query<T>(this.sql, this.params);
    return { results: result.rows };
  }

  async run(): Promise<unknown> {
    await this.database.execute(this.sql, this.params);
    return { success: true };
  }

  raw(): { sql: string; params: unknown[] } {
    return { sql: this.sql, params: this.params };
  }
}

/** 把 MySQL client 包装成 D1DatabaseLike，供 D1CachedDocumentStore 复用。 */
export class MysqlD1Database implements D1DatabaseLike {
  constructor(private readonly client: MysqlClientLike) {}

  prepare(sql: string): D1PreparedStatementLike {
    return new MysqlPreparedStatement(this, translateMysqlSql(sql));
  }

  async query<T>(sql: string, params: unknown[]) {
    return normalizeResult<T>(await this.client.query<T>(sql, params));
  }

  async execute(sql: string, params: unknown[]): Promise<void> {
    try {
      await this.client.query(sql, params);
    } catch (error) {
      // CREATE INDEX 去掉 IF NOT EXISTS 后，重启时重复索引应视为成功。
      if (/^\s*CREATE\s+INDEX/i.test(sql) && isDuplicateIndexError(error)) return;
      throw error;
    }
  }

  async batch(statements: D1PreparedStatementLike[]): Promise<unknown> {
    const run = async (client: MysqlClientLike) => {
      for (const statement of statements) {
        const { sql, params } = (statement as MysqlPreparedStatement).raw();
        try {
          await client.query(sql, params);
        } catch (error) {
          if (/^\s*CREATE\s+INDEX/i.test(sql) && isDuplicateIndexError(error)) {
            continue;
          }
          throw error;
        }
      }
    };
    if (this.client.transaction) return this.client.transaction(run);
    await this.client.query("START TRANSACTION");
    try {
      await run(this.client);
      await this.client.query("COMMIT");
    } catch (error) {
      await this.client.query("ROLLBACK");
      throw error;
    }
    return { success: true };
  }
}

/** 创建 Hyperdrive/MySQL 文档存储。 */
export function createMysqlDocumentStore(
  schema: SchemaInfo,
  client: MysqlClientLike,
): D1CachedDocumentStore {
  return new D1CachedDocumentStore(schema, new MysqlD1Database(client));
}
