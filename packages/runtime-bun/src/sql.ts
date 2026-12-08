/**
 * ============================================================================
 * Bun.SQL -> D1DatabaseLike adapter
 * ============================================================================
 *
 * Why adapt to the D1 interface shape instead of writing a new storage layer:
 *
 * `@vultro/core` already has a mature "async SQL backend" path
 * (`AsyncCachedDocumentStore` + `D1AsyncTransaction`): it uses an in-memory Map as the
 * read/write cache and commits to SQL asynchronously, with an interface identical to the
 * synchronous `DocumentStore`. That path was originally written for Cloudflare D1 but
 * only depends on the four `prepare/bind/all/run` methods — `Bun.SQL` satisfies those
 * completely.
 *
 * The Bun runtime therefore reuses that path rather than writing another SQLite storage
 * implementation: transactions, indexes, the query builder and schema validation all run
 * through the same code, so the two runtimes cannot drift apart.
 *
 * Differences from D1 (they must be converted here, otherwise
 * `AsyncCachedDocumentStore` reads undefined):
 *
 * - D1's `all()` returns `{ results: T[] }`, while `Bun.SQL` returns the array itself;
 * - D1's `first()` returns the first row or `null`, and `Bun.SQL` has no equivalent;
 * - D1's `bind()` is chained lazy binding, while `Bun.SQL` executes immediately.
 */

import type { D1DatabaseLike, D1PreparedStatementLike, D1ResultLike } from "@vultro/core";

/** Minimal structural type for a `Bun.SQL` instance (avoids depending on Bun's full type definitions). */
export interface BunSqlLike {
  /** Executes one SQL statement with positional parameters. */
  unsafe(sql: string, params?: unknown[]): Promise<unknown>;
  close(): Promise<void>;
}

/**
 * Wraps `Bun.SQL` into a D1-style database interface.
 *
 * Every `prepare` yields a lazy statement object: `bind()` records the parameters and
 * only `all()` / `run()` actually execute. That matches D1's calling style
 * (`db.prepare(...).bind(...).all()`).
 */
export function createBunSqlDatabase(sql: BunSqlLike): D1DatabaseLike {
  return {
    prepare(query: string): D1PreparedStatementLike {
      let bound: unknown[] = [];
      const statement: D1PreparedStatementLike = {
        bind(...values: unknown[]) {
          bound = values;
          return statement;
        },
        async first<T = Record<string, unknown>>(): Promise<T | null> {
          const rows = await sql.unsafe(query, bound);
          return normalizeRows<T>(rows)[0] ?? null;
        },
        async all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
          const rows = await sql.unsafe(query, bound);
          return { results: normalizeRows<T>(rows), success: true };
        },
        async run(): Promise<unknown> {
          const result = await sql.unsafe(query, bound);
          // D1's run() returns `{ success, meta }`; an equivalent shape is returned here so
          // the few places in `AsyncCachedDocumentStore` that read meta keep working.
          return { success: true, meta: metaOf(result) };
        },
      };
      return statement;
    },
    async exec(query: string): Promise<unknown> {
      await sql.unsafe(query);
      return { success: true };
    },
    async batch(statements: D1PreparedStatementLike[]): Promise<unknown> {
      const results: unknown[] = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  };
}

/**
 * `Bun.SQL` returns an "array with extra properties":
 *
 * ```ts
 * [ { id: 1, name: "a" }, count: 1, command: "SELECT", affectedRows: 0 ]
 * ```
 *
 * The array itself holds the rows and the extra properties are metadata. Only the rows are
 * kept here; anything outside the `ArrayLike` part is dropped so it is never iterated as
 * if it were a row.
 */
function normalizeRows<T>(value: unknown): T[] {
  if (!Array.isArray(value)) return [];
  return value as T[];
}

/** Extracts D1-style meta information from a `Bun.SQL` result. */
function metaOf(value: unknown): Record<string, unknown> {
  if (!Array.isArray(value)) return {};
  const rows = value as unknown as Record<string, unknown>;
  return {
    changes: typeof rows.affectedRows === "number" ? rows.affectedRows : 0,
    last_row_id: typeof rows.lastInsertRowid === "number" ? rows.lastInsertRowid : null,
    rows_written: typeof rows.count === "number" ? rows.count : 0,
  };
}
