/** Nitro 构建时生成的 Convex 注册表类型。 */
declare module "#vultro/convex-registry" {
  import type { EngineOptions } from "@vultro/core";

  const registry: Pick<
    EngineOptions,
    "modules" | "components" | "schema" | "httpRouters" | "crons" | "prefix"
  >;
  export default registry;
}

/** 在构建时选择的本地 SQLite 适配器；Cloudflare Worker 不导入该模块。 */
declare module "#vultro/sqlite" {
  export const openDatabase: typeof import("@vultro/cli/sqlite-node").openDatabase;
}
