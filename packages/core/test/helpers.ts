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

// Tests do not forward function logs to the real console by default: expected
// failure scenarios (workflow retries, Vectorize fallbacks, ...) print large stack
// traces, and the assertions inspect logLines anyway. To debug, run
// `VULTRO_TEST_LOGS=1 bun test`.
setConsoleLogForwarding(process.env.VULTRO_TEST_LOGS === "1");

/**
 * Test helper: emulates a Durable Object's SQLite storage with in-memory SQLite.
 * Apart from how the transaction API is implemented, production code and tests run
 * exactly the same DocumentStore / Transaction / QueryBuilder logic.
 */
export function createTestRuntime(options: {
  schema: unknown;
  modules: Record<string, unknown>;
  verifyToken?: TokenVerifier;
  components?: Record<string, ComponentDefinitionInput>;
  /** Arbitrary byte backend (R2 / S3 / local disk). */
  blobs?: BlobStore;
  cloudflare?: CloudflareDomainConfig;
  cloudAccount?: CloudAccountConfig;
  vectorize?: { index: VectorizeIndexLike; namespace?: string };
  /** Worker route prefix, used to check that relative storage URLs carry it. */
  prefix?: string;
  /** fetch used by integration delivery; tests can inject a capture stub. */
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
