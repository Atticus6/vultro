import { Database } from "bun:sqlite";
import { Runtime } from "../src/runtime.ts";
import { createSqlExecutorFromQueryable } from "../src/sql.ts";

/**
 * 测试辅助：用内存 SQLite 模拟 Durable Object 的 SQLite 存储。
 * 除了事务 API 的实现方式不同外，生产代码与测试走的是完全相同的
 * DocumentStore / Transaction / QueryBuilder 逻辑。
 */
export function createTestRuntime(options: {
  schema: unknown;
  modules: Record<string, unknown>;
}) {
  const db = new Database(":memory:");
  const sql = createSqlExecutorFromQueryable({
    query: (text: string) => db.query(text),
    run: (text: string, ...params) => db.run(text, ...(params as never[])),
  });
  const runtime = new Runtime({
    sql,
    schema: options.schema,
    modules: options.modules,
  });
  return { db, sql, runtime };
}

export function closeTestRuntime(context: { db: Database }) {
  context.db.close();
}
