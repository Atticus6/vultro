import {
  resolveDocStoreCreator,
  type DocStoreBackend,
  type DocStoreContext,
  type DocStoreRuntime,
} from "@vultro/core/docstore";
import type { DocumentStore } from "@vultro/core";

/**
 * SQLite document store selector (configuration only, never imports the
 * runtime classes).
 *
 * The actual implementation is registered by
 * `@vultro/docstore-sqlite/runtime`; the generated entry imports both the
 * selector and that subpath so `vultro.config.ts` never has to resolve core
 * runtime code under Node's strip-only TS loader.
 */
export function sqliteStore(): DocStoreBackend {
  return {
    name: "sqlite",
    runtimes: ["cloudflare", "cloud", "bun", "node"],
    module: "@vultro/docstore-sqlite",
    exportName: "sqliteStore",
    create(runtime: DocStoreRuntime, context: DocStoreContext): DocumentStore {
      return resolveDocStoreCreator("sqlite")(runtime, context);
    },
  };
}
