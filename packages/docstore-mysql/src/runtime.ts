import type { DocumentStore } from "@vultro/core";
import { registerDocStore, registerDocStoreDatabase } from "@vultro/core/docstore";
import { createMysqlDocumentStore, MysqlD1Database } from "./mysql.ts";

/** MySQL / TiDB 文档存储实现。 */
registerDocStore("mysql", (_runtime, context) => {
  if (!context.mysql) throw new Error("mysqlStore requires a MySQL client");
  return createMysqlDocumentStore(
    context.schema,
    context.mysql,
  ) as unknown as DocumentStore;
});

/** MySQL client → D1DatabaseLike，供运行时内部服务复用。 */
registerDocStoreDatabase("mysql", (_runtime, context) => {
  if (!context.mysql) throw new Error("mysqlStore requires a MySQL client");
  return new MysqlD1Database(context.mysql);
});
