/**
 * ============================================================================
 * Worker RPC entrypoints
 * ============================================================================
 *
 * Cloudflare Workers RPC requires entrypoint classes to extend `WorkerEntrypoint`.
 * The core package cannot import `cloudflare:workers` directly (that module does not
 * exist in the Bun test environment), so the RPC classes are created by factories and
 * the caller may pass in the WorkerEntrypoint base class:
 *
 * ```ts
 * import { WorkerEntrypoint } from "cloudflare:workers";
 * const composition = defineWorker({
 *   modules,
 *   workerEntrypointBase: WorkerEntrypoint,
 * });
 * ```
 *
 * When no base class is passed, a plain class is used so unit tests and non-Worker
 * environments work too.
 *
 * Responsibilities of the three entrypoints:
 * - DataService: lets isolated UDFs read and write data through the service binding;
 * - UdfExecutorRpc: the RPC entry point for running query / mutation / action;
 * - SyncTransportRpc: broadcasts committed versions to the SyncDO.
 */

import type { DurableObjectNamespaceLike, RuntimeEnv } from "./platform.ts";
import { syncShardNames } from "@vultro/core";

/** Default RPC base class; production should pass WorkerEntrypoint from the caller. */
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
 * Public contract of the DataService RPC entrypoint.
 *
 * The factory returns an anonymous class, and inferring its return type would drag
 * `private` fields into `.d.ts`; TypeScript then reports TS4094 (cannot generate a
 * declaration for an anonymous type with private members). Declaring the public methods
 * explicitly both fixes declaration emit and keeps the published types to a stable API.
 */
export interface DataServiceRpcInstance {
  /** Fields that a custom WorkerEntrypoint base class may expose. */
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

/** Public contract of UdfExecutorRpc (see the declaration notes on `DataServiceRpcInstance`). */
export interface UdfExecutorRpcInstance {
  /** Fields that a custom WorkerEntrypoint base class may expose. */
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

/** Public contract of SyncTransportRpc (see the declaration notes on `DataServiceRpcInstance`). */
export interface SyncTransportRpcInstance {
  /** Fields that a custom WorkerEntrypoint base class may expose. */
  ctx?: unknown;
  env?: unknown;
  notify(version: number, shard?: number): Promise<unknown>;
  broadcast(version: number): Promise<unknown>;
}

/** Creates the DataService RPC entrypoint. */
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

    /** Remote storage interface for the isolated UDF worker. */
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

/** Creates the UdfExecutorRpc RPC entrypoint. */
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

    /** Single entry point; `kind` selects query / mutation / action. */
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

/** Creates the SyncTransportRpc RPC entrypoint. */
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

    /** Notifies a single shard; the first shard by default. */
    async notify(version: number, shard = 0) {
      const env = this.runtimeEnv;
      const shardCount = Number(env.VULTRO_SYNC_SHARDS ?? 1) || 1;
      const names = syncShardNames(shardCount);
      const name = names[shard] ?? names[0]!;
      return fetchBinding(env, binding, name, "/notify", { version });
    }

    /** Broadcasts the same committed version to every shard. */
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
