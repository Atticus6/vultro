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
 *   并容忍重复索引错误；
 * - `PRAGMA table_info(t)` → information_schema 查询；
 * - `key` 是 MySQL 保留字，做列名时要加反引号；
 * - TEXT 列不能直接做索引键或带 DEFAULT 值，建表 / 建索引时补前缀长度或
 *   降级成 VARCHAR（见 `fixMysqlTextKeys`）。
 */

import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  D1ResultLike,
} from "@vultro/core/d1";
import { AsyncCachedDocumentStore } from "@vultro/core";
import type { SchemaInfo } from "@vultro/core/schema-info";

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

/**
 * `key` 在 MySQL / TiDB 中是保留字，但 core 的 DDL 用它做列名。
 *
 * 只给「不在字符串或反引号里、且不是 PRIMARY/UNIQUE KEY 约束关键字」的
 * `key` 加反引号；否则会把约束语法或字符串字面量改坏。
 */
function quoteMysqlKey(sql: string): string {
  let result = "";
  let inString = false;
  let inBacktick = false;
  for (let i = 0; i < sql.length; i++) {
    const char = sql[i]!;
    if (inBacktick) {
      result += char;
      if (char === "`") inBacktick = false;
      continue;
    }
    if (char === "`") {
      inBacktick = true;
      result += char;
      continue;
    }
    if (char === "'") {
      // MySQL 用 '' 表示字符串内的单引号，连续两个引号不切换状态。
      if (inString && sql[i + 1] === "'") {
        result += "''";
        i++;
        continue;
      }
      inString = !inString;
      result += char;
      continue;
    }
    if (
      !inString &&
      /[A-Za-z_]/.test(char) &&
      (i === 0 || !/[A-Za-z0-9_]/.test(sql[i - 1]!))
    ) {
      const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(i))![0];
      const previousWord = result.trimEnd().split(/\s+/).at(-1)?.toLowerCase();
      const isConstraintKeyword =
        word.toLowerCase() === "key" &&
        (previousWord === "primary" ||
          previousWord === "unique" ||
          previousWord === "foreign");
      result += word.toLowerCase() === "key" && !isConstraintKeyword ? "`key`" : word;
      i += word.length - 1;
      continue;
    }
    result += char;
  }
  return result;
}

/** 把 SQLite 风格 SQL 转成 MySQL 可执行 SQL。 */
export function translateMysqlSql(text: string): string {
  // SQLite 的 `PRAGMA table_info(t)` 用于「列是否存在」的兼容检查；
  // MySQL 对应 information_schema.columns。表名来自 core 内部常量，
  // 这里仍用白名单正则，避免把任意 SQL 拼进查询。
  const pragma =
    /^\s*PRAGMA\s+table_info\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*;?\s*$/i.exec(text);
  if (pragma) {
    return `SELECT column_name AS name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = '${pragma[1]}'`;
  }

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
  return quoteMysqlKey(sql);
}

/**
 * MySQL 不允许 BLOB/TEXT 列直接做索引键，必须指定前缀长度。
 *
 * core 的 DDL 在 SQLite / Postgres 上统一用 TEXT 存 id / name / token 等短
 * 字符串，这里在 DDL 层补上前缀长度，避免为 MySQL 单独维护一套表结构。
 * 191 是 utf8mb4 下单列 764 字节的经验值，四列复合主键仍不会触及
 * InnoDB 的 3072 字节上限；Vultro 的 id 都是短 ID，前缀足够区分。
 */
const MYSQL_TEXT_KEY_PREFIX = 191;

/** 按表名记录 TEXT 列；CREATE INDEX 在 CREATE TABLE 之后执行，需要这些元信息。 */
type MysqlTextColumns = Map<string, Set<string>>;

/** 给主键 / 索引列清单中的 TEXT 列补前缀长度。 */
function addTextKeyPrefixes(columns: string, textColumns: Set<string>): string {
  return columns
    .split(",")
    .map((part) => {
      const trimmed = part.trim();
      const name = trimmed.split(/\s+/)[0]?.replace(/`/g, "").toLowerCase();
      if (name && textColumns.has(name)) {
        return `${trimmed}(${MYSQL_TEXT_KEY_PREFIX})`;
      }
      return trimmed;
    })
    .join(", ");
}

/**
 * 修正 DDL 里的 TEXT 键列，让同一份 core DDL 能在 MySQL / TiDB 上执行。
 *
 * - `CREATE TABLE`：记录 TEXT 列；行内 `TEXT PRIMARY KEY` 改成
 *   `VARCHAR(191) PRIMARY KEY`，表级主键里的 TEXT 列补前缀长度；
 * - `CREATE INDEX`：根据已记录的表结构给 TEXT 列补前缀长度。
 *
 * 状态按 `MysqlD1Database` 实例保存；D1Cached 先建表再建索引，顺序是确定的。
 */
function fixMysqlTextKeys(sql: string, textColumnsByTable: MysqlTextColumns): string {
  const createTable =
    /^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?`?(\w+)`?\s*\(([\s\S]*)\)\s*;?\s*$/i.exec(
      sql,
    );
  if (createTable) {
    const table = createTable[1]!.toLowerCase();
    const body = createTable[2]!;
    const textColumns = new Set<string>();
    for (const match of body.matchAll(/^\s*`?(\w+)`?\s+TEXT\b/gim)) {
      textColumns.add(match[1]!.toLowerCase());
    }
    textColumnsByTable.set(table, textColumns);

    let fixedBody = body.replace(
      /(`?\w+`?\s+)TEXT(\s+(?:NOT\s+NULL\s+)?PRIMARY\s+KEY\b)/gi,
      `$1VARCHAR(${MYSQL_TEXT_KEY_PREFIX})$2`,
    );
    // MySQL 不允许 TEXT/BLOB 列带 DEFAULT 值；core 的 `namespace TEXT NOT NULL DEFAULT ''`
    // 只是短字符串，改成 VARCHAR 即可保留默认值语义。
    fixedBody = fixedBody.replace(
      /(`?\w+`?\s+)TEXT(\s+NOT\s+NULL\s+)?(DEFAULT\s+)/gi,
      `$1VARCHAR(${MYSQL_TEXT_KEY_PREFIX})$2$3`,
    );
    fixedBody = fixedBody.replace(
      /PRIMARY\s+KEY\s*\(([^)]*)\)/gi,
      (_match, list: string) => `PRIMARY KEY (${addTextKeyPrefixes(list, textColumns)})`,
    );
    return sql.replace(body, fixedBody);
  }

  const createIndex =
    /^(\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+\S+\s+ON\s+`?(\w+)`?\s*)\(([^)]*)\)([\s\S]*)$/i.exec(
      sql,
    );
  if (createIndex) {
    const textColumns = textColumnsByTable.get(createIndex[2]!.toLowerCase());
    if (textColumns?.size) {
      return `${createIndex[1]}(${addTextKeyPrefixes(createIndex[3]!, textColumns)})${createIndex[4]}`;
    }
  }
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

/** 把 MySQL client 包装成 D1DatabaseLike，供 AsyncCachedDocumentStore 复用。 */
export class MysqlD1Database implements D1DatabaseLike {
  /** 建表时记录 TEXT 列，供后续 CREATE INDEX 补前缀长度。 */
  private readonly textColumnsByTable: MysqlTextColumns = new Map();

  constructor(private readonly client: MysqlClientLike) {}

  prepare(sql: string): D1PreparedStatementLike {
    const translated = fixMysqlTextKeys(translateMysqlSql(sql), this.textColumnsByTable);
    return new MysqlPreparedStatement(this, translated);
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
): AsyncCachedDocumentStore {
  return new AsyncCachedDocumentStore(schema, new MysqlD1Database(client));
}
