/**
 * Cloudflare Durable Object 的最小平台类型。
 *
 * 不直接依赖 `@cloudflare/workers-types` 有两个好处：
 * 1. 本包可以在 Bun 里做单元测试；
 * 2. 运行时只使用真正需要的 API，避免平台类型污染核心逻辑。
 *
 * 这些接口是结构化类型，Cloudflare 运行时传入的真实对象天然满足它们。
 */

import type { SqlStorageLike } from "@vultro/core";

export interface DurableObjectStorageLike {
  /** SQLite 存储（`storage: "sqlite"` 的 DO 才有）。 */
  sql?: SqlStorageLike;
  /** 同步事务包装器，用于原子提交。 */
  transactionSync?<T>(fn: () => T): T;
  /** 分布式 alarm，用于 WebSocket 保活等定时任务。 */
  setAlarm?(scheduledTime: number): Promise<void>;
  getAlarm?(): Promise<number | null>;
  deleteAlarm?(): Promise<void>;
}

export interface DurableObjectStateLike {
  storage: DurableObjectStorageLike;
  /** 允许在请求结束后继续执行后台任务。 */
  waitUntil?(promise: Promise<unknown>): void;
  blockConcurrencyWhile?<T>(fn: () => Promise<T>): Promise<T>;
}

export interface DurableObjectStubLike {
  fetch(request: Request | string, init?: RequestInit): Promise<Response>;
}

export interface DurableObjectGetOptions {
  /** Cloudflare location hint，例如 enam / weur / apac / eeur。 */
  locationHint?: string;
}

export interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown, options?: DurableObjectGetOptions): DurableObjectStubLike;
}

/** Worker / Durable Object 的 env 形状。 */
export interface RuntimeEnv {
  VULTRO_DO?: DurableObjectNamespaceLike;
  VULTRO_SYNC_DO?: DurableObjectNamespaceLike;
  [key: string]: unknown;
}
