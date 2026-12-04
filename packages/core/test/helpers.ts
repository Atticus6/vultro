import { Database } from "bun:sqlite";
import { sqliteStore } from "../../docstore-sqlite/src/index.ts";
import "../../docstore-sqlite/src/runtime.ts";
import type { TokenVerifier } from "../src/auth.ts";
import { createRuntimeGraph } from "../src/components.ts";
import type { ComponentDefinitionInput } from "../src/components.ts";
import { Runtime } from "../src/runtime.ts";
import { createSqlExecutorFromQueryable } from "../src/sql.ts";
import { setConsoleLogForwarding } from "../src/logging.ts";
import type { BlobStore } from "../src/storage/index.ts";
import type { CloudAccountConfig, CloudflareDomainConfig } from "../src/project.ts";
import type { VectorizeIndexLike } from "../src/vector.ts";

// 测试默认不把函数日志转发到真实 console：预期失败场景（workflow 重试、
// Vectorize 降级等）会打印大量错误栈，断言仍然检查 logLines。需要调试时
// 运行 `VULTRO_TEST_LOGS=1 bun test`。
setConsoleLogForwarding(process.env.VULTRO_TEST_LOGS === "1");

/**
 * 测试辅助：用内存 SQLite 模拟 Durable Object 的 SQLite 存储。
 * 除了事务 API 的实现方式不同外，生产代码与测试走的是完全相同的
 * DocumentStore / Transaction / QueryBuilder 逻辑。
 */
export function createTestRuntime(options: {
  schema: unknown;
  modules: Record<string, unknown>;
  verifyToken?: TokenVerifier;
  components?: Record<string, ComponentDefinitionInput>;
  /** 任意字节后端（R2 / S3 / 本地磁盘）。 */
  blobs?: BlobStore;
  cloudflare?: CloudflareDomainConfig;
  cloudAccount?: CloudAccountConfig;
  vectorize?: { index: VectorizeIndexLike; namespace?: string };
  /** Worker 路由前缀；用于验证相对存储 URL 是否带上它。 */
  prefix?: string;
  /** 集成投递使用的 fetch；测试可注入捕获器。 */
  integrationFetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}) {
  const db = new Database(":memory:");
  const sql = createSqlExecutorFromQueryable({
    query: (text: string) => db.query(text),
    run: (text: string, ...params) => db.run(text, ...(params as never[])),
  });
  const runtime = createRuntimeGraph({
    sql,
    schema: options.schema,
    modules: options.modules,
    components: options.components,
    docStore: sqliteStore(),
    verifyToken: options.verifyToken,
    blobs: options.blobs,
    prefix: options.prefix,
    cloudflare: options.cloudflare,
    cloudAccount: options.cloudAccount,
    vectorize: options.vectorize,
    integrationFetch: options.integrationFetch,
  });
  return { db, sql, runtime };
}

export function closeTestRuntime(context: { db: Database }) {
  context.db.close();
}
