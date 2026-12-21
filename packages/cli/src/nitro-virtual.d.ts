/** 构建时由 CLI 注入的注册表、平台适配器和开发配置。 */
declare module "#vultro-cli/registry" {
  const registry: import("./server-runtime-common.ts").RuntimeRegistry;
  export default registry;
}

declare module "#vultro-cli/sqlite" {
  export const openDatabase: typeof import("./sqlite-node.ts").openDatabase;
}

declare module "#vultro-cli/settings" {
  const settings: { rootDir?: string; memory?: boolean };
  export default settings;
}
