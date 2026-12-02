import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { createBunRuntime, type BunRuntime, type BunRuntimeOptions } from "@vultro/bun";
import { createNodeSql } from "./sql.ts";

/**
 * `@vultro/node` 的运行时组合。
 *
 * 与 Bun 适配层共享全部内核能力（事务 / 查询 / 同步 / 存储），差异只在：
 * - SQL 驱动换成 `node:sqlite`（Node 22+ 内置）；
 * - HTTP / WebSocket 外壳在 `server.ts` 里用 `node:http` + `ws` 实现。
 */
export type NodeRuntime = BunRuntime;

/** `createNodeRuntime` 的选项。 */
export interface NodeRuntimeOptions extends Omit<BunRuntimeOptions, "database"> {
  /**
   * SQLite 文件路径。
   *
   * 不传时使用 `<dataDir>/data.sqlite`；`dataDir` 也不传时是
   * `process.cwd()/.vultro`。
   */
  database?: string;
}

/** 创建 Node 运行时（内部复用 `createBunRuntime` + `node:sqlite`）。 */
export async function createNodeRuntime(
  options: NodeRuntimeOptions,
): Promise<NodeRuntime> {
  const databasePath =
    options.database ?? join(options.dataDir ?? ".vultro", "data.sqlite");
  mkdirSync(dirname(databasePath), { recursive: true });

  return createBunRuntime({
    ...options,
    database: createNodeSql(databasePath),
  });
}
