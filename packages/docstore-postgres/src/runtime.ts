import type { DocumentStore } from "@vultro/core";
import { registerDocStore, registerDocStoreDatabase } from "@vultro/core/docstore";
import { createHyperdriveDocumentStore, PostgresD1Database } from "./hyperdrive.ts";

/** Postgres 文档存储实现（Hyperdrive / pg client 共用）。 */
registerDocStore("postgres", (_runtime, context) => {
  if (!context.postgres) throw new Error("pgStore requires a Postgres client");
  return createHyperdriveDocumentStore(
    context.schema,
    context.postgres,
  ) as unknown as DocumentStore;
});

/** Postgres client → D1DatabaseLike，供运行时内部服务复用。 */
registerDocStoreDatabase("postgres", (_runtime, context) => {
  if (!context.postgres) throw new Error("pgStore requires a Postgres client");
  return new PostgresD1Database(context.postgres);
});
