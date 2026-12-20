/**
 * Cloudflare Worker / Durable Object 运行时用到的最小结构类型。
 *
 * 这里不引入 @cloudflare/workers-types，避免与 bun-types 的 DOM / 全局声明冲突；
 * 只声明插件实际访问的 binding、DO storage 与 R2 bucket 方法。
 */

/** DO SQLite `exec()` 返回的游标；较新 workerd 提供 toArray()，也兼容可迭代实现。 */
export interface SqlCursorLike extends Iterable<Record<string, unknown>> {
  toArray?(): Record<string, unknown>[];
  readonly rowsWritten?: number;
}

/** Durable Object 的 SQLite 存储 API。 */
export interface DoSqlStorageLike {
  readonly databaseSize?: number;
  exec(sql: string, ...params: unknown[]): SqlCursorLike;
}

/** Durable Object `ctx.storage` 的最小接口。 */
export interface DurableObjectStorageLike {
  readonly sql: DoSqlStorageLike;
  transactionSync<T>(callback: () => T): T;
  setAlarm(scheduledTime: number): void | Promise<void>;
  deleteAlarm(): void | Promise<void>;
}

/** Durable Object state（Nitro 的 cloudflare:durable:init 传入）。 */
export interface DurableObjectStateLike {
  readonly storage: DurableObjectStorageLike;
  waitUntil?(promise: Promise<unknown>): void;
}

/** R2 对象的最小读取接口。 */
export interface R2ObjectLike {
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
  customMetadata?: Record<string, string>;
  httpMetadata?: { contentType?: string };
}

/** R2 bucket 的最小接口（Workers 与 Miniflare 都满足）。 */
export interface R2BucketLike {
  put(
    key: string,
    value: string | ArrayBuffer | Uint8Array | null,
    options?: {
      customMetadata?: Record<string, string>;
      httpMetadata?: { contentType?: string };
    },
  ): Promise<unknown>;
  get(key: string): Promise<R2ObjectLike | null>;
  delete(key: string): Promise<void>;
  list(options?: {
    prefix?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{
    objects: Array<{ key: string; size?: number }>;
    truncated: boolean;
    cursor?: string;
  }>;
}

/** DO stub 只需要转发 fetch。 */
export interface DurableObjectStubLike {
  fetch(request: Request): Promise<Response>;
}

/** Durable Object 命名空间 binding。 */
export interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStubLike;
}

/** Cloudflare Worker 的 env（wrangler.json 里声明的绑定与变量）。 */
export interface CloudflareEnvLike {
  /** Nitro 内置的 $DurableObject 类；绑定名与类名都为 $DurableObject。 */
  $DurableObject?: DurableObjectNamespaceLike;
  /** 插件默认创建的 R2 bucket binding。 */
  VULTRO_R2?: R2BucketLike;
  /** 兼容用户手动声明的其它 R2 binding 名称。 */
  R2?: R2BucketLike;
  FILES?: R2BucketLike;
  /** Convex 管理 token（wrangler vars / secret）。 */
  CONVEX_ADMIN_TOKEN?: string;
  /** 外部访问地址（生成文件绝对 URL 用）。 */
  CONVEX_URL?: string;
  /** 旧字段兼容：Vultro 平台注入的 token / 地址。 */
  VULTRO_ADMIN_TOKEN?: string;
  VULTRO_DEPLOYMENT_URL?: string;
  [key: string]: unknown;
}

/** Nitro cloudflare 运行时挂在 Request.runtime.cloudflare 上的信息。 */
export interface CloudflareRequestInfo {
  env?: CloudflareEnvLike;
  context?: unknown;
}
