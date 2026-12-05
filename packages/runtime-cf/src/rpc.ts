/**
 * ============================================================================
 * Worker RPC entrypoints
 * ============================================================================
 *
 * Cloudflare Workers RPC 要求 entrypoint 类继承 `WorkerEntrypoint`。核心包不能
 * 直接 import `cloudflare:workers`（Bun 测试环境没有该模块），因此 RPC 类由
 * 工厂创建，并允许调用方传入 WorkerEntrypoint 基类：
 *
 * ```ts
 * import { WorkerEntrypoint } from "cloudflare:workers";
 * const composition = defineWorker({
 *   modules,
 *   workerEntrypointBase: WorkerEntrypoint,
 * });
 * ```
 *
 * 未传入基类时使用普通类，便于单元测试和非 Worker 环境使用。
 *
 * 这三个 entrypoint 的职责：
 * - DataService：让 isolated UDF 通过 service binding 读写数据；
 * - UdfExecutorRpc：执行 query / mutation / action 的 RPC 入口；
 * - SyncTransportRpc：把提交版本广播到 SyncDO。
 */

import type { DurableObjectNamespaceLike, RuntimeEnv } from "./platform.ts";
import { syncShardNames } from "@vultro/core";

/** 默认 RPC 基类；生产环境应由调用方传入 WorkerEntrypoint。 */
export class PlainRpcEntrypoint {
  constructor(
    public readonly ctx: unknown,
    public readonly env: RuntimeEnv,
  ) {}
}

export type RpcEntrypointBase = abstract new (
  ctx: any,
  env: any,
) => { env?: RuntimeEnv } | unknown;

export interface RpcBindingNames {
  runtimeDO?: string;
  syncDO?: string;
}

export interface RpcEntrypointOptions {
  workerEntrypointBase?: RpcEntrypointBase;
  bindings?: RpcBindingNames;
}

function readEnv(instance: unknown, fallback?: RuntimeEnv): RuntimeEnv {
  const env = (instance as { env?: RuntimeEnv } | null)?.env ?? fallback;
  if (!env) throw new Error("RPC entrypoint is missing Workers env");
  return env;
}

function parseJson(value: string | undefined): unknown {
  if (value === undefined || value === "") return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

async function fetchBinding(
  env: RuntimeEnv,
  bindingName: string,
  instanceName: string,
  path: string,
  body: unknown,
): Promise<unknown> {
  const namespace = env[bindingName] as DurableObjectNamespaceLike | undefined;
  if (!namespace || typeof namespace.get !== "function") {
    throw new Error(`Missing Durable Object binding "${bindingName}"`);
  }
  const stub = namespace.get(namespace.idFromName(instanceName));
  const response = await stub.fetch(
    new Request(`https://rpc.internal${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  const text = await response.text();
  if (text === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function dataRequestBody(
  path: string,
  argsJson: string,
  identityJson?: string,
): Record<string, unknown> {
  return {
    path,
    args: parseJson(argsJson) ?? {},
    ...(identityJson ? { identity: parseJson(identityJson) } : {}),
  };
}

/**
 * DataService RPC entrypoint 对外的公开契约。
 *
 * 工厂返回的是匿名 class，直接推导返回类型会把 `private` 字段带进 `.d.ts`，
 * TypeScript 会报 TS4094（无法为含私有成员的匿名类型生成声明）。这里显式
 * 声明公开方法，既解决声明生成，也让发布包的类型只暴露稳定接口。
 */
export interface DataServiceRpcInstance {
  /** 自定义 WorkerEntrypoint 基类可能暴露的字段。 */
  ctx?: unknown;
  env?: unknown;
  query(path: string, argsJson?: string, identityJson?: string): Promise<unknown>;
  mutation(path: string, argsJson?: string, identityJson?: string): Promise<unknown>;
  action(path: string, argsJson?: string, identityJson?: string): Promise<unknown>;
  storeGet(table: string, id: string): Promise<unknown>;
  storeScan(table: string): Promise<unknown>;
  storeCommit(writes: unknown[], timestamp: number): Promise<unknown>;
  storeSearch(
    table: string,
    index: string,
    tokens: string[],
    filters: Array<{ field: string; valueJson: string }>,
  ): Promise<unknown>;
  storeVector(table: string, index: string): Promise<unknown>;
  storeNextCommit(): Promise<unknown>;
  storageStore(data: string, contentType?: string): Promise<unknown>;
  storageGet(storageId: string): Promise<unknown>;
  storageGetMetadata(storageId: string): Promise<unknown>;
  storageGetUrl(storageId: string): Promise<unknown>;
  storageDelete(storageId: string): Promise<unknown>;
  storageGenerateUploadUrl(): Promise<unknown>;
  schedulerRunAt(
    runAt: number,
    path: string,
    argsJson: string,
    kind: "mutation" | "action",
    id?: string,
  ): Promise<unknown>;
  schedulerCancel(id: string): Promise<unknown>;
  runQuery(path: string, argsJson?: string, identityJson?: string): Promise<unknown>;
  runMutation(path: string, argsJson?: string, identityJson?: string): Promise<unknown>;
  runAction(path: string, argsJson?: string, identityJson?: string): Promise<unknown>;
}

/** UdfExecutorRpc 对外的公开契约（见 `DataServiceRpcInstance` 的声明说明）。 */
export interface UdfExecutorRpcInstance {
  /** 自定义 WorkerEntrypoint 基类可能暴露的字段。 */
  ctx?: unknown;
  env?: unknown;
  query(path: string, argsJson?: string, identityJson?: string): Promise<unknown>;
  mutation(path: string, argsJson?: string, identityJson?: string): Promise<unknown>;
  action(path: string, argsJson?: string, identityJson?: string): Promise<unknown>;
  execute(
    kind: "query" | "mutation" | "action",
    path: string,
    argsJson?: string,
    identityJson?: string,
  ): Promise<unknown>;
}

/** SyncTransportRpc 对外的公开契约（见 `DataServiceRpcInstance` 的声明说明）。 */
export interface SyncTransportRpcInstance {
  /** 自定义 WorkerEntrypoint 基类可能暴露的字段。 */
  ctx?: unknown;
  env?: unknown;
  notify(version: number, shard?: number): Promise<unknown>;
  broadcast(version: number): Promise<unknown>;
}

/** 创建 DataService RPC entrypoint。 */
export function createDataServiceRpc(
  options: RpcEntrypointOptions = {},
): new (ctx: unknown, env: RuntimeEnv) => DataServiceRpcInstance {
  const base = (options.workerEntrypointBase ?? PlainRpcEntrypoint) as unknown as new (
    ctx: unknown,
    env: RuntimeEnv,
  ) => PlainRpcEntrypoint;
  const binding = options.bindings?.runtimeDO ?? "VULTRO_DO";
  return class DataService extends (base as new (
    ctx: unknown,
    env: RuntimeEnv,
  ) => PlainRpcEntrypoint) {
    private get runtimeEnv(): RuntimeEnv {
      return readEnv(this);
    }

    async query(path: string, argsJson = "{}", identityJson?: string) {
      return fetchBinding(
        this.runtimeEnv,
        binding,
        "global",
        "/internal/query",
        dataRequestBody(path, argsJson, identityJson),
      );
    }

    async mutation(path: string, argsJson = "{}", identityJson?: string) {
      return fetchBinding(
        this.runtimeEnv,
        binding,
        "global",
        "/internal/mutation",
        dataRequestBody(path, argsJson, identityJson),
      );
    }

    async action(path: string, argsJson = "{}", identityJson?: string) {
      return fetchBinding(
        this.runtimeEnv,
        binding,
        "global",
        "/internal/action",
        dataRequestBody(path, argsJson, identityJson),
      );
    }

    /** isolated UDF worker 的远程存储接口。 */
    async storeGet(table: string, id: string) {
      const body = (await fetchBinding(
        this.runtimeEnv,
        binding,
        "global",
        "/internal/store/get",
        { table, id },
      )) as { doc?: unknown } | null;
      return body?.doc ?? null;
    }

    async storeScan(table: string) {
      const body = (await fetchBinding(
        this.runtimeEnv,
        binding,
        "global",
        "/internal/store/scan",
        { table },
      )) as { docs?: unknown[] } | null;
      return body?.docs ?? [];
    }

    async storeCommit(writes: unknown[], timestamp: number) {
      return fetchBinding(this.runtimeEnv, binding, "global", "/internal/store/commit", {
        writes,
        timestamp,
      });
    }

    async storeSearch(
      table: string,
      index: string,
      tokens: string[],
      filters: Array<{ field: string; valueJson: string }>,
    ) {
      const body = (await fetchBinding(
        this.runtimeEnv,
        binding,
        "global",
        "/internal/store/search",
        { table, index, tokens, filters },
      )) as { ids?: string[] | null } | null;
      return body?.ids ?? null;
    }

    async storeVector(table: string, index: string) {
      const body = (await fetchBinding(
        this.runtimeEnv,
        binding,
        "global",
        "/internal/store/vector",
        { table, index },
      )) as {
        entries?: Array<{ docId: string; vector: number[]; bytes: number }> | null;
      } | null;
      return body?.entries ?? null;
    }

    async storeNextCommit() {
      const body = (await fetchBinding(
        this.runtimeEnv,
        binding,
        "global",
        "/internal/store/next-commit",
        {},
      )) as { version?: number } | null;
      return Number(body?.version ?? 0);
    }

    async storageStore(data: string, contentType?: string) {
      const body = (await fetchBinding(
        this.runtimeEnv,
        binding,
        "global",
        "/internal/storage/store",
        { data, contentType },
      )) as { storageId?: string } | null;
      return String(body?.storageId ?? "");
    }

    async storageGet(storageId: string) {
      const body = (await fetchBinding(
        this.runtimeEnv,
        binding,
        "global",
        "/internal/storage/get",
        { storageId },
      )) as { data?: string | null } | null;
      return body?.data ?? null;
    }

    async storageGetMetadata(storageId: string) {
      const body = (await fetchBinding(
        this.runtimeEnv,
        binding,
        "global",
        "/internal/storage/metadata",
        { storageId },
      )) as {
        metadata?: { size: number; contentType?: string } | null;
      } | null;
      return body?.metadata ?? null;
    }

    async storageGetUrl(storageId: string) {
      const body = (await fetchBinding(
        this.runtimeEnv,
        binding,
        "global",
        "/internal/storage/url",
        { storageId },
      )) as { url?: string | null } | null;
      return body?.url ?? null;
    }

    async storageDelete(storageId: string) {
      await fetchBinding(this.runtimeEnv, binding, "global", "/internal/storage/delete", {
        storageId,
      });
    }

    async storageGenerateUploadUrl() {
      const body = (await fetchBinding(
        this.runtimeEnv,
        binding,
        "global",
        "/internal/storage/upload-url",
        {},
      )) as { url?: string } | null;
      return String(body?.url ?? "");
    }

    async schedulerRunAt(
      runAt: number,
      path: string,
      argsJson: string,
      kind: "mutation" | "action",
      id?: string,
    ) {
      const body = (await fetchBinding(
        this.runtimeEnv,
        binding,
        "global",
        "/internal/scheduler/run-at",
        { path, args: parseJson(argsJson) ?? {}, runAt, kind, id },
      )) as { id?: string } | null;
      return String(body?.id ?? "");
    }

    async schedulerCancel(id: string) {
      await fetchBinding(
        this.runtimeEnv,
        binding,
        "global",
        "/internal/scheduler/cancel",
        { id },
      );
    }

    async runQuery(path: string, argsJson = "{}", identityJson?: string) {
      return this.query(path, argsJson, identityJson);
    }

    async runMutation(path: string, argsJson = "{}", identityJson?: string) {
      return this.mutation(path, argsJson, identityJson);
    }

    async runAction(path: string, argsJson = "{}", identityJson?: string) {
      return this.action(path, argsJson, identityJson);
    }
  };
}

/** 创建 UdfExecutorRpc RPC entrypoint。 */
export function createUdfExecutorRpc(
  options: RpcEntrypointOptions = {},
): new (ctx: unknown, env: RuntimeEnv) => UdfExecutorRpcInstance {
  const base = (options.workerEntrypointBase ?? PlainRpcEntrypoint) as unknown as new (
    ctx: unknown,
    env: RuntimeEnv,
  ) => PlainRpcEntrypoint;
  const binding = options.bindings?.runtimeDO ?? "VULTRO_DO";
  return class UdfExecutorRpc extends (base as new (
    ctx: unknown,
    env: RuntimeEnv,
  ) => PlainRpcEntrypoint) {
    private get runtimeEnv(): RuntimeEnv {
      return readEnv(this);
    }

    async query(path: string, argsJson = "{}", identityJson?: string) {
      return fetchBinding(
        this.runtimeEnv,
        binding,
        "global",
        "/internal/query",
        dataRequestBody(path, argsJson, identityJson),
      );
    }

    async mutation(path: string, argsJson = "{}", identityJson?: string) {
      return fetchBinding(
        this.runtimeEnv,
        binding,
        "global",
        "/internal/mutation",
        dataRequestBody(path, argsJson, identityJson),
      );
    }

    async action(path: string, argsJson = "{}", identityJson?: string) {
      return fetchBinding(
        this.runtimeEnv,
        binding,
        "global",
        "/internal/action",
        dataRequestBody(path, argsJson, identityJson),
      );
    }

    /** 统一入口；kind 决定调用 query / mutation / action。 */
    async execute(
      kind: "query" | "mutation" | "action",
      path: string,
      argsJson = "{}",
      identityJson?: string,
    ) {
      return this[kind](path, argsJson, identityJson);
    }
  };
}

/** 创建 SyncTransportRpc RPC entrypoint。 */
export function createSyncTransportRpc(
  options: RpcEntrypointOptions = {},
): new (ctx: unknown, env: RuntimeEnv) => SyncTransportRpcInstance {
  const base = (options.workerEntrypointBase ?? PlainRpcEntrypoint) as unknown as new (
    ctx: unknown,
    env: RuntimeEnv,
  ) => PlainRpcEntrypoint;
  const binding = options.bindings?.syncDO ?? "VULTRO_SYNC_DO";
  return class SyncTransportRpc extends (base as new (
    ctx: unknown,
    env: RuntimeEnv,
  ) => PlainRpcEntrypoint) {
    private get runtimeEnv(): RuntimeEnv {
      return readEnv(this);
    }

    /** 通知单个 shard；默认第一个 shard。 */
    async notify(version: number, shard = 0) {
      const env = this.runtimeEnv;
      const shardCount = Number(env.VULTRO_SYNC_SHARDS ?? 1) || 1;
      const names = syncShardNames(shardCount);
      const name = names[shard] ?? names[0]!;
      return fetchBinding(env, binding, name, "/notify", { version });
    }

    /** 向所有 shard 广播同一个提交版本。 */
    async broadcast(version: number) {
      const env = this.runtimeEnv;
      const shardCount = Number(env.VULTRO_SYNC_SHARDS ?? 1) || 1;
      const names = syncShardNames(shardCount);
      return Promise.all(
        names.map((name) => fetchBinding(env, binding, name, "/notify", { version })),
      );
    }
  };
}
