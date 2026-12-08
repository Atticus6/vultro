/**
 * ============================================================================
 * Postgres document store adapter
 * ============================================================================
 *
 * The actual SQL client is chosen by the application (for example `pg` or
 * `postgres`). This module defines a minimal async client interface and adapts
 * D1-style SQL to Postgres:
 *
 * - `?` placeholders → `$1..$n`;
 * - `INTEGER PRIMARY KEY AUTOINCREMENT` → `BIGSERIAL PRIMARY KEY`;
 * - `REAL` → `DOUBLE PRECISION`;
 * - `INSERT OR IGNORE/REPLACE` → `INSERT ... ON CONFLICT DO NOTHING`.
 *
 * Reuses the document / search / vector index logic of
 * `AsyncCachedDocumentStore` so the two stores cannot diverge semantically. The
 * application only supplies a Postgres client:
 *
 * ```ts
 * const runtime = createRuntime({
 *   ...
 *   postgres: { client: new Client({ connectionString: env.POSTGRES_URL }) },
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

/** Minimal Postgres SQL client interface; both `pg` and `postgres` can adapt to it. */
export interface PostgresClientLike {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: T[]; rowCount?: number | null }>;
  transaction?<T>(callback: (client: PostgresClientLike) => Promise<T>): Promise<T>;
}

/** Translate D1/SQLite-style SQL into SQL that Postgres can execute. */
export function translatePostgresSql(text: string): string {
  // SQLite's `PRAGMA table_info(t)` backs the compatibility check for "does
  // this column exist"; the Postgres equivalent is information_schema.columns.
  // The table name comes from core-internal constants, but it still goes
  // through an allow-list regex so no arbitrary SQL can be spliced in.
  const pragma =
    /^\s*PRAGMA\s+table_info\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*;?\s*$/i.exec(text);
  if (pragma) {
    return `SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = '${pragma[1]}'`;
  }

  let sql = text
    .replace(/INTEGER\s+PRIMARY\s+KEY\s+AUTOINCREMENT/gi, "BIGSERIAL PRIMARY KEY")
    // SQLite's INTEGER is 64-bit while Postgres INTEGER is 32-bit, so epoch
    // millis (such as the `at` of an execution log) would overflow. Promote
    // everything to BIGINT.
    .replace(/\bINTEGER\b/g, "BIGINT")
    .replace(/\bREAL\b/g, "DOUBLE PRECISION");

  if (/^\s*INSERT\s+OR\s+(REPLACE|IGNORE)\s+INTO/i.test(sql)) {
    sql = sql.replace(/^\s*INSERT\s+OR\s+(REPLACE|IGNORE)\s+INTO/i, "INSERT INTO");
    if (!/\bON\s+CONFLICT\b/i.test(sql)) {
      sql = `${sql.trimEnd()} ON CONFLICT DO NOTHING`;
    }
  }

  // Turn ? into $1..$n, skipping question marks inside single-quoted strings.
  let result = "";
  let index = 0;
  let inString = false;
  for (let i = 0; i < sql.length; i++) {
    const char = sql[i]!;
    if (char === "'") {
      // Postgres escapes a quote inside a string as '', so two consecutive
      // quotes must not toggle the state.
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

  /** Used internally by batch. */
  raw(): { sql: string; params: unknown[] } {
    return { sql: this.sql, params: this.params };
  }
}

/** Wrap a Postgres client as a D1DatabaseLike for AsyncCachedDocumentStore. */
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

/** Create a Postgres document store. */
export function createPostgresDocumentStore(
  schema: SchemaInfo,
  client: PostgresClientLike,
): AsyncCachedDocumentStore {
  return new AsyncCachedDocumentStore(schema, new PostgresD1Database(client));
}
