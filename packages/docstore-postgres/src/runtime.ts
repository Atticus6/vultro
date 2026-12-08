import type { DocumentStore } from "@vultro/core";
import { registerDocStore, registerDocStoreDatabase } from "@vultro/core/docstore";
import { createPostgresDocumentStore, PostgresD1Database } from "./postgres.ts";

/** Postgres document store implementation (pg client). */
registerDocStore("postgres", (_runtime, context) => {
  if (!context.postgres) throw new Error("pgStore requires a Postgres client");
  return createPostgresDocumentStore(
    context.schema,
    context.postgres,
  ) as unknown as DocumentStore;
});

/** Postgres client → D1DatabaseLike, reused by internal runtime services. */
registerDocStoreDatabase("postgres", (_runtime, context) => {
  if (!context.postgres) throw new Error("pgStore requires a Postgres client");
  return new PostgresD1Database(context.postgres);
});
