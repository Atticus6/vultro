import { randomUUID } from "node:crypto";
import mysql from "../../docstore-mysql/src/driver.ts";
import type { MysqlClientLike } from "@vultro/core";

/**
 * 真实 MySQL / TiDB 测试上下文。
 *
 * 连接串从环境变量传入，**不要写进代码或提交**：
 *
 * ```bash
 * VULTRO_TEST_MYSQL_URL='mysql://...' bun test
 * ```
 *
 * 每个测试创建独立 database，结束 `DROP DATABASE ...`，不会污染连接串里
 * 的默认库（TiDB Cloud 的 `sys`）。TiDB Cloud 要求 TLS，这里统一开启
 * SSL；本地 MySQL 没有 TLS 时请改用支持 TLS 的实例，或自行调整 helper。
 */
export interface MysqlTestContext {
  /** 适配 `MysqlD1Database` 的最小 client。 */
  client: MysqlClientLike;
  /** 本次测试独占的 database 名称。 */
  database: string;
  /** 删除 database 并关闭连接。 */
  close(): Promise<void>;
}

/** 创建一个隔离 database 的 MySQL 测试上下文。 */
export async function createMysqlTestContext(
  connectionString: string,
): Promise<MysqlTestContext> {
  const connection = await mysql.createConnection({
    uri: connectionString,
    ssl: { rejectUnauthorized: false },
  });

  const database = `vultro_test_${randomUUID().replace(/-/g, "")}`;
  await connection.query(`CREATE DATABASE \`${database}\``);
  await connection.query(`USE \`${database}\``);

  const client: MysqlClientLike = {
    async query<T = Record<string, unknown>>(text: string, values?: unknown[]) {
      const [rows] = await connection.query(text, values);
      if (Array.isArray(rows)) {
        return { rows: rows as T[] };
      }
      const header = rows as { affectedRows?: number; insertId?: number };
      return {
        rows: [],
        affectedRows: header.affectedRows,
        insertId: header.insertId,
      };
    },
    async transaction<T>(callback: (client: MysqlClientLike) => Promise<T>) {
      await connection.beginTransaction();
      try {
        const result = await callback(client);
        await connection.commit();
        return result;
      } catch (error) {
        await connection.rollback();
        throw error;
      }
    },
  };

  return {
    client,
    database,
    async close() {
      try {
        await connection.query(`DROP DATABASE IF EXISTS \`${database}\``);
      } finally {
        await connection.end();
      }
    },
  };
}
