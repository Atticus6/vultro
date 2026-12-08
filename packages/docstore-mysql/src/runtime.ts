import type { DocumentStore } from "@vultro/core";
import { registerDocStore, registerDocStoreDatabase } from "@vultro/core/docstore";
import { createMysqlDocumentStore, MysqlD1Database } from "./mysql.ts";

/** MySQL / TiDB document store implementation. */
registerDocStore("mysql", (_runtime, context) => {
  if (!context.mysql) throw new Error("mysqlStore requires a MySQL client");
  return createMysqlDocumentStore(
    context.schema,
    context.mysql,
  ) as unknown as DocumentStore;
});

/** MySQL client → D1DatabaseLike, reused by internal runtime services. */
registerDocStoreDatabase("mysql", (_runtime, context) => {
  if (!context.mysql) throw new Error("mysqlStore requires a MySQL client");
  return new MysqlD1Database(context.mysql);
});
