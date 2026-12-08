/**
 * ============================================================================
 * MySQL document store adapter
 * ============================================================================
 *
 * Dialect differences between MySQL and SQLite / Postgres:
 *
 * - placeholders stay `?`, no rewrite needed;
 * - `INTEGER PRIMARY KEY AUTOINCREMENT` → `BIGINT AUTO_INCREMENT PRIMARY KEY`;
 * - `REAL` → `DOUBLE`;
 * - `INSERT OR REPLACE` → `REPLACE INTO`;
 * - `INSERT OR IGNORE` → `INSERT IGNORE`;
 * - `INSERT ... ON CONFLICT ... DO UPDATE` → `REPLACE INTO` (the upserts issued
 *   by D1Cached always carry full rows, so whole-row replacement is
 *   equivalent);
 * - `CREATE INDEX IF NOT EXISTS` is not portable to MySQL, so `IF NOT EXISTS`
 *   is dropped and duplicate-index errors are tolerated;
 * - `PRAGMA table_info(t)` → an information_schema query;
 * - `key` is a MySQL reserved word, so it needs backticks when used as a
 *   column name;
 * - TEXT columns cannot be index keys or carry DEFAULT values, so table /
 *   index creation adds a prefix length or downgrades them to VARCHAR (see
 *   `fixMysqlTextKeys`).
 */

import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  D1ResultLike,
} from "@vultro/core/d1";
import { AsyncCachedDocumentStore } from "@vultro/core";
import type { SchemaInfo } from "@vultro/core/schema-info";

/** Minimal MySQL client interface; also accepts the mysql2/promise tuple return. */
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
 * `key` is reserved in MySQL / TiDB but core's DDL uses it as a column name.
 *
 * Backtick only the `key` tokens that are outside strings and backticks and are
 * not part of a PRIMARY/UNIQUE KEY constraint, otherwise constraint syntax or
 * string literals would be corrupted.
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
      // MySQL escapes a quote inside a string as '', so two consecutive quotes
      // must not toggle the state.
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

/** Translate SQLite-style SQL into SQL that MySQL can execute. */
export function translateMysqlSql(text: string): string {
  // SQLite's `PRAGMA table_info(t)` backs the compatibility check for "does
  // this column exist"; the MySQL equivalent is information_schema.columns.
  // The table name comes from core-internal constants, but it still goes
  // through an allow-list regex so no arbitrary SQL can be spliced in.
  const pragma =
    /^\s*PRAGMA\s+table_info\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*;?\s*$/i.exec(text);
  if (pragma) {
    return `SELECT column_name AS name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = '${pragma[1]}'`;
  }

  let sql = text
    // `window` is reserved in MySQL 8; core's usage limits DDL quotes it with
    // double quotes for SQLite / Postgres compatibility, so MySQL needs
    // backticks instead.
    .replace(/"window"/g, "`window`")
    .replace(
      /INTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT/gi,
      "BIGINT AUTO_INCREMENT PRIMARY KEY",
    )
    // SQLite's INTEGER is 64-bit while MySQL INT is 32-bit, so epoch millis
    // would overflow.
    .replace(/\bINTEGER\b/g, "BIGINT")
    .replace(/\bREAL\b/g, "DOUBLE")
    .replace(/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS/gi, "CREATE INDEX");

  // Every whole-row upsert issued by D1Cached can become a MySQL REPLACE.
  sql = sql.replace(
    /\bINSERT\s+INTO\b([\s\S]*?)\s+ON\s+CONFLICT\s*\([^)]*\)\s+DO\s+UPDATE\s+SET[\s\S]*$/i,
    "REPLACE INTO$1",
  );
  sql = sql.replace(/^\s*INSERT\s+OR\s+REPLACE\s+INTO/i, "REPLACE INTO");
  sql = sql.replace(/^\s*INSERT\s+OR\s+IGNORE\s+INTO/i, "INSERT IGNORE INTO");
  return quoteMysqlKey(sql);
}

/**
 * MySQL forbids BLOB/TEXT columns as index keys directly; a prefix length is
 * required.
 *
 * Core's DDL stores short strings such as id / name / token as TEXT on both
 * SQLite and Postgres, so the prefix is added at the DDL layer instead of
 * maintaining a separate MySQL-only schema. 191 is the rule-of-thumb for one
 * utf8mb4 column (764 bytes): even a four-column composite primary key stays
 * under InnoDB's 3072-byte limit, and Vultro IDs are short enough that the
 * prefix is plenty to differentiate them.
 */
const MYSQL_TEXT_KEY_PREFIX = 191;

/** Record TEXT columns per table; CREATE INDEX runs after CREATE TABLE and needs this metadata. */
type MysqlTextColumns = Map<string, Set<string>>;

/** Add a prefix length to TEXT columns in a primary key / index column list. */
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
 * Fix the TEXT key columns in DDL so the same core DDL runs on MySQL / TiDB.
 *
 * - `CREATE TABLE`: record the TEXT columns; inline `TEXT PRIMARY KEY` becomes
 *   `VARCHAR(191) PRIMARY KEY`, and TEXT columns in a table-level primary key
 *   get a prefix length;
 * - `CREATE INDEX`: add prefix lengths to TEXT columns using the recorded table
 *   definition.
 *
 * State is kept per `MysqlD1Database` instance; D1Cached always creates tables
 * before indexes, so the ordering is deterministic.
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
    // MySQL forbids DEFAULT values on TEXT/BLOB columns; core's
    // `namespace TEXT NOT NULL DEFAULT ''` holds a short string, so switching it
    // to VARCHAR keeps the default value semantics.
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

/** Wrap a MySQL client as a D1DatabaseLike for AsyncCachedDocumentStore. */
export class MysqlD1Database implements D1DatabaseLike {
  /** TEXT columns recorded during CREATE TABLE so later CREATE INDEX statements can add prefixes. */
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
      // After dropping IF NOT EXISTS from CREATE INDEX, a duplicate index on
      // restart must be treated as success.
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

/** Create a MySQL document store. */
export function createMysqlDocumentStore(
  schema: SchemaInfo,
  client: MysqlClientLike,
): AsyncCachedDocumentStore {
  return new AsyncCachedDocumentStore(schema, new MysqlD1Database(client));
}
