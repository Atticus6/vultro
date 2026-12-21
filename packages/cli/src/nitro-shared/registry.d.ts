/** Nitro 构建时生成的 Convex 注册表类型。 */
declare module "#vultro/convex-registry" {
  import type { EngineOptions } from "@vultro/core";

  const registry: Pick<
    EngineOptions,
    "modules" | "components" | "schema" | "httpRouters" | "crons" | "prefix"
  >;
  export default registry;
}
