/**
 * ============================================================================
 * 异步 SQL（D1 / 本地 SQLite 适配器）的最小结构化类型
 * ============================================================================
 *
 * 这里只声明文件元数据持久化真正用到的 D1 API；Cloudflare D1、Bun SQL、
 * node:sqlite 适配器都与它结构兼容。结构定义放在 core 内部，避免 Storage
 * 后端包与 core 之间形成依赖环。
 */

export interface StorageD1ResultLike<T = unknown> {
  results?: T[];
}

export interface StorageD1PreparedStatementLike {
  bind(...values: unknown[]): StorageD1PreparedStatementLike;
  all<T = Record<string, unknown>>(): Promise<StorageD1ResultLike<T>>;
  run(): Promise<unknown>;
}

export interface StorageD1DatabaseLike {
  prepare(sql: string): StorageD1PreparedStatementLike;
  batch?(statements: StorageD1PreparedStatementLike[]): Promise<unknown>;
}
