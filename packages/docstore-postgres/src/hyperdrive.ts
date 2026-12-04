/**
 * ============================================================================
 * Hyperdrive / Postgres 文档存储适配器
 * ============================================================================
 *
 * Cloudflare Hyperdrive 本身只提供连接字符串；真正的 SQL 客户端由应用选择
 * （例如 `pg` 或 `postgres`）。这里定义一个最小的异步 client 接口，并把
 * D1 风格的 SQL 适配到 Postgres：
 *
 * - `?` 占位符 → `$1..$n`；
 * - `INTEGER PRIMARY KEY AUTOINCREMENT` → `BIGSERIAL PRIMARY KEY`；
 * - `REAL` → `DOUBLE PRECISION`；
 * - `INSERT OR IGNORE/REPLACE` → `INSERT ... ON CONFLICT DO NOTHING`。
 *
 * 复用 `AsyncCachedDocumentStore` 的文档 / 搜索 / 向量索引逻辑，避免两套存储
 * 语义分叉。应用只需提供 Hyperdrive client：
 *
 * ```ts
 * const runtime = createRuntime({
 *   ...
 *   hyperdrive: { client: new Client({ connectionString: env.HYPERDRIVE.connectionString }) },
 * });
 * ```
 */

import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  D1ResultLike,
} from "@vultro/core/d1";
import { AsyncCachedDocumentStore } from "@vultro/core";
import type { SchemaInfo } from "@vultro/core/schema-info";

/** Hyperdrive 背后的 SQL client 最小接口；`pg` / `postgres` 都可适配。 */
export interface PostgresClientLike {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: T[]; rowCount?: number | null }>;
  transaction?<T>(callback: (client: PostgresClientLike) => Promise<T>): Promise<T>;
}

/** 把 D1/SQLite 风格 SQL 转成 Postgres 可执行 SQL。 */
export function translatePostgresSql(text: string): string {
  // SQLite 的 `PRAGMA table_info(t)` 用于「列是否存在」的兼容检查；
  // Postgres 对应 information_schema.columns。表名来自 core 内部常量，
  // 这里仍用白名单正则，避免把任意 SQL 拼进查询。
  const pragma =
    /^\s*PRAGMA\s+table_info\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*;?\s*$/i.exec(text);
  if (pragma) {
    return `SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = '${pragma[1]}'`;
  }

  let sql = text
    .replace(/INTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT/gi, "BIGSERIAL PRIMARY KEY")
    // SQLite 的 INTEGER 是 64 位；Postgres 的 INTEGER 是 32 位，存 epoch
    // millis（例如执行日志的 at）会溢出。统一提升到 BIGINT。
    .replace(/\bINTEGER\b/g, "BIGINT")
    .replace(/\bREAL\b/g, "DOUBLE PRECISION");

  if (/^\s*INSERT\s+OR\s+(REPLACE|IGNORE)\s+INTO/i.test(sql)) {
    sql = sql.replace(/^\s*INSERT\s+OR\s+(REPLACE|IGNORE)\s+INTO/i, "INSERT INTO");
    if (!/\bON\s+CONFLICT\b/i.test(sql)) {
      sql = `${sql.trimEnd()} ON CONFLICT DO NOTHING`;
    }
  }

  // 把 ? 转成 $1..$n；跳过单引号字符串里的问号。
  let result = "";
  let index = 0;
  let inString = false;
  for (let i = 0; i < sql.length; i++) {
    const char = sql[i]!;
    if (char === "'") {
      // Postgres 用 '' 表示字符串内的单引号，连续两个引号不切换状态。
      if (inString && sql[i + 1] === "'") {
        result += "''";
        i++;
        continue;
      }
      inString = !inString;
      result += char;
      continue;
    }
    if (!inString && char === "?") {
      index += 1;
      result += `$${index}`;
      continue;
    }
    result += char;
  }
  return result;
}

class PostgresPreparedStatement implements D1PreparedStatementLike {
  constructor(
    private readonly database: PostgresD1Database,
    private readonly sql: string,
    private readonly params: unknown[] = [],
  ) {}

  bind(...values: unknown[]): D1PreparedStatementLike {
    return new PostgresPreparedStatement(this.database, this.sql, values);
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const rows = await this.database.rows<T>(this.sql, this.params);
    return rows[0] ?? null;
  }

  async all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
    const rows = await this.database.rows<T>(this.sql, this.params);
    return { results: rows };
  }

  async run(): Promise<unknown> {
    await this.database.execute(this.sql, this.params);
    return { success: true };
  }

  /** batch 内部使用。 */
  raw(): { sql: string; params: unknown[] } {
    return { sql: this.sql, params: this.params };
  }
}

/** 把 Hyperdrive client 包装成 D1DatabaseLike，供 AsyncCachedDocumentStore 复用。 */
export class PostgresD1Database implements D1DatabaseLike {
  constructor(private readonly client: PostgresClientLike) {}

  prepare(sql: string): D1PreparedStatementLike {
    return new PostgresPreparedStatement(this, translatePostgresSql(sql));
  }

  async rows<T>(sql: string, params: unknown[]): Promise<T[]> {
    const result = await this.client.query<T>(sql, params);
    return result.rows ?? [];
  }

  async execute(sql: string, params: unknown[]): Promise<void> {
    await this.client.query(sql, params);
  }

  async batch(statements: D1PreparedStatementLike[]): Promise<unknown> {
    const run = async (client: PostgresClientLike) => {
      for (const statement of statements) {
        const { sql, params } = (statement as PostgresPreparedStatement).raw();
        await client.query(sql, params);
      }
    };
    if (this.client.transaction) return this.client.transaction(run);
    await this.client.query("BEGIN");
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

/** 创建 Hyperdrive/Postgres 文档存储。 */
export function createHyperdriveDocumentStore(
  schema: SchemaInfo,
  client: PostgresClientLike,
): AsyncCachedDocumentStore {
  return new AsyncCachedDocumentStore(schema, new PostgresD1Database(client));
}
