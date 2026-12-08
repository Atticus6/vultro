import {
  resolveDocStoreCreator,
  type DocStoreBackend,
  type DocStoreContext,
  type DocStoreRuntime,
} from "@vultro/core/docstore";
import type { DocumentStore } from "@vultro/core";

/**
 * D1 document store selector (configuration only).
 *
 * The implementation is registered by `@vultro/docstore-d1/runtime`.
 */
export function d1Store(): DocStoreBackend {
  return {
    name: "d1",
    runtimes: ["cloudflare", "cloud"],
    module: "@vultro/docstore-d1",
    exportName: "d1Store",
    create(runtime: DocStoreRuntime, context: DocStoreContext): DocumentStore {
      return resolveDocStoreCreator("d1")(runtime, context);
    },
  };
}
