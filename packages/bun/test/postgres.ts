import { randomUUID } from "node:crypto";
import { SQL } from "bun";
import type { HyperdriveClientLike } from "@vultro/core";

/**
 * 真实 Postgres（Neon / Hyperdrive）测试上下文 —— Bun 原生 SQL 版。
 *
 * Bun 1.4 起内置 `SQL` 客户端，Postgres / MySQL 都直接支持，因此 Bun 运行时
 * 不需要 `pg` / `mysql2` 这类驱动依赖；core 也只保留 `HyperdriveClientLike`
 * 抽象接口，真正的连接由各运行时包自己创建。
 *
 * 为什么每个测试用独立 schema：
 * - `D1CachedDocumentStore` 使用固定的 `_vultro_*` 表名，多个测试共用一个
 *   database 会互相看到数据；
 * - 用 `SET search_path` 把本次测试的建表 / 查询限定在独立 schema 里，测试结束
 *   `DROP SCHEMA ... CASCADE`，不会污染远端数据库的 `public`。
 *
 * 连接串从环境变量传入，**不要写进代码或提交**：
 *
 * ```bash
 * VULTRO_TEST_POSTGRES_URL='postgresql://...' bun test
 * ```
 */
export interface PostgresTestContext {
  /** 适配 `PostgresD1Database` 的最小 client。 */
  client: HyperdriveClientLike;
  /** 本次测试独占的 schema 名称。 */
  schema: string;
  /** 删除 schema 并关闭连接。 */
  close(): Promise<void>;
}

/**
 * 创建一个隔离 schema 的 Postgres 测试上下文。
 *
 * 先建 schema，再 `reserve()` 一条独占连接执行 `SET search_path`：Bun 的
 * `SQL` 默认使用连接池，普通 `SET` 会随连接漂移，独占连接才能保证后续
 * 建表 / 查询都落在本次测试的 schema 里。
 */
export async function createPostgresTestContext(
  connectionString: string,
): Promise<PostgresTestContext> {
  const schema = `vultro_test_${randomUUID().replace(/-/g, "")}`;

  const bootstrap = new SQL(connectionString);
  try {
    await bootstrap.unsafe(`CREATE SCHEMA "${schema}"`);
  } finally {
    await bootstrap.close();
  }

  const sql = new SQL(connectionString, { max: 1 });
  const reserved = await sql.reserve();
  await reserved.unsafe(`SET search_path TO "${schema}"`);

  const client: HyperdriveClientLike = {
    async query<T = Record<string, unknown>>(text: string, values?: unknown[]) {
      const result = await reserved.unsafe<T[]>(text, values as unknown[]);
      return { rows: result as T[], rowCount: result.affectedRows };
    },
  };

  return {
    client,
    schema,
    async close() {
      try {
        const cleanup = new SQL(connectionString);
        try {
          await cleanup.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        } finally {
          await cleanup.close();
        }
      } finally {
        await reserved.release();
        await sql.close();
      }
    },
  };
}
