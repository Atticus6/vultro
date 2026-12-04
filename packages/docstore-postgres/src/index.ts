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
 * Postgres 文档存储选择器（纯配置）。
 *
 * 实现由 `@vultro/docstore-postgres/runtime` 注册；Cloudflare 上连接由
 * Hyperdrive / `postgres` 绑定注入，Bun / Node 由应用注入 `pg` client。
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
