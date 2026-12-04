import { randomUUID } from "node:crypto";
import { Client } from "@vultro/docstore-postgres/driver";
import type { PostgresClientLike } from "@vultro/core";

/**
 * 真实 Postgres（Neon / Hyperdrive）测试上下文。
 *
 * 为什么每个测试用独立 schema：
 * - `AsyncCachedDocumentStore` 使用固定的 `_vultro_*` / 表名，多个测试共用一个
 *   database 会互相看到数据；
 * - 通过 `SET search_path` 把本次测试的建表 / 查询限定在独立 schema 里，
 *   测试结束 `DROP SCHEMA ... CASCADE`，不会污染 Neon 的 `public`。
 *
 * 连接串从环境变量传入，**不要写进代码或提交**：
 *
 * ```bash
 * VULTRO_TEST_POSTGRES_URL='postgresql://...' bun test
 * ```
 *
 * 没有设置环境变量时，调用方应该跳过测试（见 Node / Bun 的
 * `postgres.test.ts`）。
 */
export interface PostgresTestContext {
  /** 适配 `PostgresD1Database` 的最小 client。 */
  client: PostgresClientLike;
  /** 本次测试独占的 schema 名称。 */
  schema: string;
  /** 删除 schema 并关闭连接。 */
  close(): Promise<void>;
}

/** 创建一个隔离 schema 的 Postgres 测试上下文。 */
export async function createPostgresTestContext(
  connectionString: string,
): Promise<PostgresTestContext> {
  const pg = new Client({ connectionString });
  await pg.connect();

  const schema = `vultro_test_${randomUUID().replace(/-/g, "")}`;
  await pg.query(`CREATE SCHEMA "${schema}"`);
  await pg.query(`SET search_path TO "${schema}"`);

  const client: PostgresClientLike = {
    async query<T = Record<string, unknown>>(text: string, values?: unknown[]) {
      const result = await pg.query(text, values);
      return { rows: result.rows as T[], rowCount: result.rowCount };
    },
  };

  return {
    client,
    schema,
    async close() {
      try {
        await pg.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await pg.end();
      }
    },
  };
}
