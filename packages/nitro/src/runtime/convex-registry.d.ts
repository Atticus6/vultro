/** 在构建时选择的本地 SQLite 适配器；Cloudflare Worker 不导入该模块。 */
declare module "#vultro/sqlite" {
  export const openDatabase: typeof import("@vultro/cli/sqlite-node").openDatabase;
}
