import {
  resolveDocStoreCreator,
  resolveDocStoreDatabaseCreator,
  type DocStoreBackend,
  type DocStoreContext,
  type DocStoreDatabaseContext,
  type DocStoreRuntime,
} from "@vultro/core/docstore";
import type { DocumentStore } from "@vultro/core";

/**
 * MySQL / TiDB document store selector (configuration only).
 *
 * The implementation is registered by `@vultro/docstore-mysql/runtime`.
 */
export function mysqlStore(): DocStoreBackend {
  return {
    name: "mysql",
    runtimes: ["cloudflare", "cloud", "bun", "node"],
    module: "@vultro/docstore-mysql",
    exportName: "mysqlStore",
    create(runtime: DocStoreRuntime, context: DocStoreContext): DocumentStore {
      return resolveDocStoreCreator("mysql")(runtime, context);
    },
    createDatabase(runtime: DocStoreRuntime, context: DocStoreDatabaseContext) {
      const create = resolveDocStoreDatabaseCreator("mysql");
      if (!create) {
        throw new Error("mysql docstore database adapter is not registered");
      }
      return create(runtime, context);
    },
  };
}
