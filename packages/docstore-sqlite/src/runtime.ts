import { AsyncCachedDocumentStore } from "@vultro/core";
import { registerDocStore } from "@vultro/core/docstore";
import { DocumentStore } from "./store.ts";

/**
 * SQLite document store implementation.
 *
 * - Cloudflare synchronous DO SQLite: `DocumentStore(sql, schema)`;
 * - Bun / Node async SQLite adapter: `AsyncCachedDocumentStore(schema, d1)`.
 */
registerDocStore("sqlite", (_runtime, context) => {
  // On async runtimes (Bun / Node) `sql` is only a placeholder executor that
  // signals "the synchronous path is unavailable", so check `d1` first; the
  // synchronous DocumentStore is used only for Cloudflare DO SQLite (no d1).
  if (context.d1) {
    return new AsyncCachedDocumentStore(
      context.schema,
      context.d1,
    ) as unknown as DocumentStore;
  }
  if (context.sql) return new DocumentStore(context.sql, context.schema);
  throw new Error("sqliteStore requires a SQL or D1 database");
});
