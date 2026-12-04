import { randomUUID } from "node:crypto";
import { SQL } from "bun";
import type { MysqlClientLike } from "@vultro/core";

/**
 * 真实 MySQL / TiDB 测试上下文 —— Bun 原生 SQL 版。
 *
 * Bun 1.4 起内置 `SQL` 客户端原生支持 MySQL / MariaDB，占位符就是 `?`，
 * 因此 Bun 运行时完全不需要 `mysql2` 依赖；core 只保留 `MysqlClientLike`
 * 抽象接口，连接由运行时包自己创建。
 *
 * 每个测试创建独立 database，结束 `DROP DATABASE ...`，避免固定表名互相污染。
 * 连接串从环境变量传入，**不要写进代码或提交**：
 *
 * ```bash
 * VULTRO_TEST_MYSQL_URL='mysql://...' bun test
 * ```
 *
 * TiDB Cloud 要求 TLS，这里统一 `tls: "require"`；本地 MySQL 若未开启 TLS，
 * 把这个选项改成 `false` 即可。
 */
export interface MysqlTestContext {
  /** 适配 `MysqlD1Database` 的最小 client。 */
  client: MysqlClientLike;
  /** 本次测试独占的 database 名称。 */
  database: string;
  /** 删除 database 并关闭连接。 */
  close(): Promise<void>;
}

/** 把连接串指向新建的测试 database（保留账号、密码、host 与参数）。 */
function withDatabase(connectionString: string, database: string): string {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.toString();
}

/** 把 Bun 原生 SQL（含事务上下文）适配成 core 的 `MysqlClientLike`。 */
function adaptSql(sql: SQL): MysqlClientLike {
  return {
    async query<T = Record<string, unknown>>(text: string, values?: unknown[]) {
      const result = await sql.unsafe<T[]>(text, values as unknown[]);
      return {
        rows: result as T[],
        affectedRows: result.affectedRows,
        insertId: Number(result.lastInsertRowid ?? 0),
      };
    },
    async transaction<T>(callback: (client: MysqlClientLike) => Promise<T>) {
      // `sql.begin` 把事务连接作为 scoped client 传入回调；包装后交给 core。
      return sql.begin((tx) => callback(adaptSql(tx as SQL)));
    },
  };
}

/** 创建一个隔离 database 的 MySQL 测试上下文。 */
export async function createMysqlTestContext(
  connectionString: string,
): Promise<MysqlTestContext> {
  const database = `vultro_test_${randomUUID().replace(/-/g, "")}`;

  const bootstrap = new SQL(connectionString, { tls: "require" });
  try {
    await bootstrap.unsafe(`CREATE DATABASE \`${database}\``);
  } finally {
    await bootstrap.close();
  }

  const sql = new SQL(withDatabase(connectionString, database), { tls: "require" });
  return {
    client: adaptSql(sql),
    database,
    async close() {
      try {
        const cleanup = new SQL(connectionString, { tls: "require" });
        try {
          await cleanup.unsafe(`DROP DATABASE IF EXISTS \`${database}\``);
        } finally {
          await cleanup.close();
        }
      } finally {
        await sql.close();
      }
    },
  };
}
