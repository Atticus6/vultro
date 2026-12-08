/**
 * Minimal platform types for Cloudflare Durable Objects.
 *
 * Not depending on `@cloudflare/workers-types` has two benefits:
 * 1. this package can be unit tested inside Bun;
 * 2. the runtime only uses the APIs it actually needs, so platform types do not
 *    leak into the core logic.
 *
 * These interfaces are structural types, so the real objects handed over by the
 * Cloudflare runtime satisfy them naturally.
 */

import type { SqlStorageLike } from "@vultro/core";

export interface DurableObjectStorageLike {
  /** SQLite storage (only available on DOs configured with `storage: "sqlite"`). */
  sql?: SqlStorageLike;
  /** Synchronous transaction wrapper used for atomic commits. */
  transactionSync?<T>(fn: () => T): T;
  /** Distributed alarm, used for scheduled work such as WebSocket keep-alive. */
  setAlarm?(scheduledTime: number): Promise<void>;
  getAlarm?(): Promise<number | null>;
  deleteAlarm?(): Promise<void>;
}

export interface DurableObjectStateLike {
  storage: DurableObjectStorageLike;
  /** Allows background work to continue after the request has finished. */
  waitUntil?(promise: Promise<unknown>): void;
  blockConcurrencyWhile?<T>(fn: () => Promise<T>): Promise<T>;
}

export interface DurableObjectStubLike {
  fetch(request: Request | string, init?: RequestInit): Promise<Response>;
}

export interface DurableObjectGetOptions {
  /** Cloudflare location hint, for example enam / weur / apac / eeur. */
  locationHint?: string;
}

export interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown, options?: DurableObjectGetOptions): DurableObjectStubLike;
}

/** Shape of the env passed to Workers / Durable Objects. */
export interface RuntimeEnv {
  VULTRO_DO?: DurableObjectNamespaceLike;
  VULTRO_SYNC_DO?: DurableObjectNamespaceLike;
  [key: string]: unknown;
}
