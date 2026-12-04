import { AsyncCachedDocumentStore } from "@vultro/core";
import { registerDocStore } from "@vultro/core/docstore";
import { DocumentStore } from "./store.ts";

/**
 * SQLite 文档存储实现。
 *
 * - Cloudflare 同步 DO SQLite：`DocumentStore(sql, schema)`；
 * - Bun / Node 的异步 SQLite 适配器：`AsyncCachedDocumentStore(schema, d1)`。
 */
registerDocStore("sqlite", (_runtime, context) => {
  // 异步运行时（Bun / Node）的 `sql` 只是「同步路径不可用」的占位执行器，
  // 因此必须先看 d1；Cloudflare DO SQLite 没有 d1，才会使用同步 DocumentStore。
  if (context.d1) {
    return new AsyncCachedDocumentStore(
      context.schema,
      context.d1,
    ) as unknown as DocumentStore;
  }
  if (context.sql) return new DocumentStore(context.sql, context.schema);
  throw new Error("sqliteStore requires a SQL or D1 database");
});
