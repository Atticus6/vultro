import {
  resolveDocStoreCreator,
  type DocStoreBackend,
  type DocStoreContext,
  type DocStoreRuntime,
} from "@vultro/core/docstore";
import type { DocumentStore } from "@vultro/core";

/**
 * D1 文档存储选择器（纯配置）。
 *
 * 实现由 `@vultro/docstore-d1/runtime` 注册。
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
