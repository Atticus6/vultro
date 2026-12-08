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
 * Postgres document store selector (configuration only).
 *
 * The implementation is registered by `@vultro/docstore-postgres/runtime`; the
 * connection is injected by the application as a `pg` client (Cloudflare custom
 * entry, Bun and Node all take the same path).
 */
export function pgStore(): DocStoreBackend {
  return {
    name: "postgres",
    runtimes: ["cloudflare", "cloud", "bun", "node"],
    module: "@vultro/docstore-postgres",
    exportName: "pgStore",
    create(runtime: DocStoreRuntime, context: DocStoreContext): DocumentStore {
      return resolveDocStoreCreator("postgres")(runtime, context);
    },
    createDatabase(runtime: DocStoreRuntime, context: DocStoreDatabaseContext) {
      const create = resolveDocStoreDatabaseCreator("postgres");
      if (!create) {
        throw new Error("postgres docstore database adapter is not registered");
      }
      return create(runtime, context);
    },
  };
}
