/**
 * ============================================================================
 * Bun.SQL → D1DatabaseLike 适配器
 * ============================================================================
 *
 * 为什么要适配成 D1 的接口形状，而不是新写一套存储：
 *
 * `@vultro/core` 已经有一条成熟的「异步 SQL 后端」路径
 * （`AsyncCachedDocumentStore` + `D1AsyncTransaction`）：它用内存 Map 做读写
 * 缓存、把提交异步落到 SQL，接口与同步 `DocumentStore` 完全一致。这条路径
 * 原本是为 Cloudflare D1 写的，但它只依赖 `prepare/bind/all/run` 这四个
 * 方法——`Bun.SQL` 完全能满足。
 *
 * 因此 Bun 运行时直接复用这条路径，而不是再写一个 SQLite 存储实现：
 * 事务、索引、查询构建器、schema 校验全部走同一份代码，两个运行时的行为
 * 不会漂移。
 *
 * 与 D1 的差异（这里必须转换，否则 `AsyncCachedDocumentStore` 会读到 undefined）：
 *
 * - D1 的 `all()` 返回 `{ results: T[] }`，`Bun.SQL` 直接返回数组本身；
 * - D1 的 `first()` 返回首行或 `null`，`Bun.SQL` 没有对应方法；
 * - D1 的 `bind()` 是链式惰性绑定，`Bun.SQL` 是立即执行。
 */

import type { D1DatabaseLike, D1PreparedStatementLike, D1ResultLike } from "@vultro/core";

/** `Bun.SQL` 实例的最小结构类型（避免依赖 Bun 的完整类型定义）。 */
export interface BunSqlLike {
  /** 用位置参数执行一条 SQL。 */
  unsafe(sql: string, params?: unknown[]): Promise<unknown>;
  close(): Promise<void>;
}

/**
 * 把 `Bun.SQL` 包装成 D1 风格的数据库接口。
 *
 * 每次 `prepare` 产出一个惰性语句对象：`bind()` 记录参数，`all()` / `run()`
 * 才真正执行。这与 D1 的调用习惯一致（`db.prepare(...).bind(...).all()`）。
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
          // D1 的 run() 返回 `{ success, meta }`；这里给出等价结构，
          // 便于 `AsyncCachedDocumentStore` 里少量读取 meta 的地方正常工作。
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
 * `Bun.SQL` 返回的是「带附加属性的数组」：
 *
 * ```ts
 * [ { id: 1, name: "a" }, count: 1, command: "SELECT", affectedRows: 0 ]
 * ```
 *
 * 数组本身是行数据，附加属性是元信息。这里只取行数据，把 `ArrayLike`
 * 之外的部分丢掉，避免它们被当成某一行参与后续遍历。
 */
function normalizeRows<T>(value: unknown): T[] {
  if (!Array.isArray(value)) return [];
  return value as T[];
}

/** 从 `Bun.SQL` 的结果里提取 D1 风格的 meta 信息。 */
function metaOf(value: unknown): Record<string, unknown> {
  if (!Array.isArray(value)) return {};
  const rows = value as unknown as Record<string, unknown>;
  return {
    changes: typeof rows.affectedRows === "number" ? rows.affectedRows : 0,
    last_row_id: typeof rows.lastInsertRowid === "number" ? rows.lastInsertRowid : null,
    rows_written: typeof rows.count === "number" ? rows.count : 0,
  };
}
