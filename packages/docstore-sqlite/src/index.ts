import {
  resolveDocStoreCreator,
  type DocStoreBackend,
  type DocStoreContext,
  type DocStoreRuntime,
} from "@vultro/core/docstore";
import type { DocumentStore } from "@vultro/core";

/**
 * SQLite 文档存储选择器（纯配置，不 import 运行时类）。
 *
 * 具体实现由 `@vultro/docstore-sqlite/runtime` 注册；生成入口会同时 import
 * 选择器与该子路径，避免 `vultro.config.ts` 在 Node 的 strip-only TS 加载器
 * 下解析 core 的运行时代码。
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
