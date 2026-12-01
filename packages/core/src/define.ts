/**
 * ============================================================================
 * defineConcave 组合 API
 * ============================================================================
 *
 * 对齐 `@concavejs/runtime-cf` 的 `defineConcave`：一次返回 Worker 需要的
 * Durable Object 类、RPC entrypoints、默认导出 worker、运行时清单以及
 * Wrangler 绑定检查。
 *
 * ```ts
 * import { WorkerEntrypoint } from "cloudflare:workers";
 * import { defineConcave } from "@vultro/core";
 *
 * const concave = defineConcave({
 *   schema,
 *   modules: { messages },
 *   workerEntrypointBase: WorkerEntrypoint,
 * });
 *
 * export const {
 *   ConcaveDO, SyncDO,
 *   UdfExecutorRpc, ConcaveDataService, SyncTransportRpc,
 * } = concave;
 * export default concave.worker;
 * ```
 */

import { createRuntime } from "./durable-objects.ts";
import {
  createConcaveDataServiceRpc,
  createSyncTransportRpc,
  createUdfExecutorRpc,
  type RpcEntrypointBase,
} from "./rpc.ts";
import { createSyncCoordinatorDO } from "./sync-coordinator.ts";
import { createIsolatedUdfExecutor } from "./isolated.ts";
import { readSchema, type SchemaInfo } from "./schema.ts";

type RuntimeOptions = Parameters<typeof createRuntime>[0];

export interface DefineConcaveOptions extends RuntimeOptions {
  /** 生产环境传 `WorkerEntrypoint`；测试环境可省略。 */
  workerEntrypointBase?: RpcEntrypointBase;
  /** 自定义 DO binding 名称。 */
  bindings?: {
    concaveDO?: string;
    syncDO?: string;
  };
  /** 是否在 wrangler() 中声明 RPC service entrypoints。默认 true。 */
  rpc?: boolean;
  /** UDF 执行策略；isolated 需要 UDF_WORKER / CONCAVE_SERVICE。 */
  execution?: "inline" | "isolated";
}

export interface ConcaveRequiredBinding {
  binding: string;
  type:
    | "durable_object"
    | "d1"
    | "r2"
    | "vectorize"
    | "service"
    | "hyperdrive"
    | "kv";
  wranglerSection: string;
  className?: string;
}

export interface ConcaveWranglerFragment {
  compatibility_flags: string[];
  durable_objects: {
    bindings: Array<{ name: string; class_name: string }>;
  };
  migrations: Array<{
    tag: string;
    new_sqlite_classes: string[];
  }>;
  d1_databases?: Array<{
    binding: string;
    database_name: string;
    database_id: string;
  }>;
  r2_buckets?: Array<{ binding: string; bucket_name: string }>;
  vectorize?: Array<{ binding: string; index_name: string }>;
  services?: Array<{ binding: string; service: string; entrypoint: string }>;
  hyperdrive?: Array<{ binding: string; id: string }>;
  kv_namespaces?: Array<{ binding: string; id: string }>;
}

export interface ConcaveComposition {
  ConcaveDO: ReturnType<typeof createRuntime>["VultroDO"];
  SyncDO: ReturnType<typeof createRuntime>["VultroSyncDO"];
  SyncCoordinatorDO: ReturnType<typeof createSyncCoordinatorDO>;
  UdfExecutorRpc:
    | ReturnType<typeof createUdfExecutorRpc>
    | ReturnType<typeof createIsolatedUdfExecutor>;
  ConcaveDataService: ReturnType<typeof createConcaveDataServiceRpc>;
  SyncTransportRpc: ReturnType<typeof createSyncTransportRpc>;
  worker: ReturnType<typeof createRuntime>["worker"];
  runtime: {
    version: 1;
    execution: { strategy: "inline" | "isolated" };
    storage: {
      docstore: string;
      blobstore: string | false;
      search: "local";
      vecstore: string | false;
      reads: "primary";
    };
    sync: { topology: string; shards: number };
  };
  requiredBindings: ConcaveRequiredBinding[];
  wrangler(): ConcaveWranglerFragment;
  checkWrangler(config: unknown): string[];
}

function requiredBindings(options: DefineConcaveOptions): ConcaveRequiredBinding[] {
  const doBinding = options.bindings?.concaveDO ?? "VULTRO_DO";
  const syncBinding = options.bindings?.syncDO ?? "VULTRO_SYNC_DO";
  const bindings: ConcaveRequiredBinding[] = [
    {
      binding: doBinding,
      type: "durable_object",
      wranglerSection: "durable_objects.bindings",
      className: "VultroDO",
    },
    {
      binding: syncBinding,
      type: "durable_object",
      wranglerSection: "durable_objects.bindings",
      className: "VultroSyncDO",
    },
  ];
  const docstore = options.docstore ?? "sqlite";
  if (docstore === "d1" || docstore === "sharded") {
    const count = options.d1ShardCount ?? 0;
    if (docstore === "sharded" && count > 0) {
      for (let index = 0; index < count; index++) {
        bindings.push({
          binding: `VULTRO_D1_${index}`,
          type: "d1",
          wranglerSection: "d1_databases",
        });
      }
    } else {
      bindings.push({
        binding: "VULTRO_D1",
        type: "d1",
        wranglerSection: "d1_databases",
      });
    }
  }
  if (options.hyperdrive || options.mysql) {
    bindings.push({
      binding: "HYPERDRIVE",
      type: "hyperdrive",
      wranglerSection: "hyperdrive",
    });
  }
  if (options.r2) {
    bindings.push({
      binding: "VULTRO_R2",
      type: "r2",
      wranglerSection: "r2_buckets",
    });
  }
  if (options.vectorize) {
    bindings.push({
      binding: "VULTRO_VECTORIZE",
      type: "vectorize",
      wranglerSection: "vectorize",
    });
  }
  if ((options.sync?.topology ?? "single") === "global-auto") {
    bindings.push(
      {
        binding: "VULTRO_SYNC_COORDINATOR",
        type: "durable_object",
        wranglerSection: "durable_objects.bindings",
        className: "VultroSyncCoordinatorDO",
      },
      {
        binding: "VULTRO_SYNC_SHARD_MAP",
        type: "kv",
        wranglerSection: "kv_namespaces",
      },
    );
  }
  if (options.rpc !== false || options.execution === "isolated") {
    const existing = new Set(bindings.map((binding) => binding.binding));
    for (const [binding, entrypoint] of [
      ["UDF_WORKER", "UdfExecutorRpc"],
      ["CONCAVE_SERVICE", "ConcaveDataService"],
      ["SYNC_TRANSPORT", "SyncTransportRpc"],
    ] as const) {
      if (existing.has(binding)) continue;
      bindings.push({
        binding,
        type: "service",
        wranglerSection: "services",
      });
    }
  }
  return bindings;
}

function wranglerFragment(
  bindings: ConcaveRequiredBinding[],
): ConcaveWranglerFragment {
  const fragment: ConcaveWranglerFragment = {
    compatibility_flags: ["nodejs_compat"],
    durable_objects: { bindings: [] },
    migrations: [
      {
        tag: "v1",
        new_sqlite_classes: [
          "VultroDO",
          "VultroSyncDO",
          ...(bindings.some(
            (binding) => binding.className === "VultroSyncCoordinatorDO",
          )
            ? ["VultroSyncCoordinatorDO"]
            : []),
        ],
      },
    ],
  };
  for (const binding of bindings) {
    if (binding.type === "durable_object") {
      fragment.durable_objects.bindings.push({
        name: binding.binding,
        class_name: binding.className ?? "VultroDO",
      });
    } else if (binding.type === "d1") {
      fragment.d1_databases ??= [];
      fragment.d1_databases.push({
        binding: binding.binding,
        database_name: `${binding.binding.toLowerCase()}-db`,
        database_id: "replace-with-database-id",
      });
    } else if (binding.type === "r2") {
      fragment.r2_buckets ??= [];
      fragment.r2_buckets.push({
        binding: binding.binding,
        bucket_name: "replace-with-bucket-name",
      });
    } else if (binding.type === "vectorize") {
      fragment.vectorize ??= [];
      fragment.vectorize.push({
        binding: binding.binding,
        index_name: "replace-with-index-name",
      });
    } else if (binding.type === "service") {
      fragment.services ??= [];
      fragment.services.push({
        binding: binding.binding,
        service: "your-worker",
        entrypoint:
          binding.binding === "UDF_WORKER"
            ? "UdfExecutorRpc"
            : binding.binding === "CONCAVE_SERVICE"
              ? "ConcaveDataService"
              : binding.binding === "SYNC_TRANSPORT"
                ? "SyncTransportRpc"
                : "default",
      });
    } else if (binding.type === "hyperdrive") {
      fragment.hyperdrive ??= [];
      fragment.hyperdrive.push({
        binding: binding.binding,
        id: "replace-with-hyperdrive-id",
      });
    } else if (binding.type === "kv") {
      fragment.kv_namespaces ??= [];
      fragment.kv_namespaces.push({
        binding: binding.binding,
        id: "replace-with-kv-namespace-id",
      });
    }
  }
  return fragment;
}

function bindingNames(config: unknown, path: string): Set<string> {
  let value: unknown = config;
  for (const part of path.split(".")) {
    if (!value || typeof value !== "object") return new Set();
    value = (value as Record<string, unknown>)[part];
  }
  if (!Array.isArray(value) && value && typeof value === "object") {
    value = (value as { bindings?: unknown }).bindings;
  }
  if (!Array.isArray(value)) return new Set();
  return new Set(
    value
      .map((entry) =>
        entry && typeof entry === "object"
          ? (entry as { binding?: unknown; name?: unknown }).binding ??
            (entry as { name?: unknown }).name
          : undefined,
      )
      .filter((name): name is string => typeof name === "string"),
  );
}

/** 组合一个完整的 Vultro Worker。 */
export function defineConcave(options: DefineConcaveOptions): ConcaveComposition {
  const composition = createRuntime(options);
  const rpcOptions = {
    workerEntrypointBase: options.workerEntrypointBase,
    bindings: options.bindings,
  };
  const SyncCoordinatorDO = createSyncCoordinatorDO({
    instance: "global",
    regions: options.sync?.regions,
    shardsPerRegion: options.sync?.shardsPerRegion,
    targetConnectionsPerShard: options.sync?.targetConnectionsPerShard,
  });
  const normalizedSchema: SchemaInfo =
    options.schema &&
    typeof options.schema === "object" &&
    "tables" in options.schema &&
    (options.schema as { tables?: unknown }).tables instanceof Map
      ? (options.schema as SchemaInfo)
      : readSchema(options.schema as Parameters<typeof readSchema>[0]);
  const UdfExecutorRpc =
    options.execution === "isolated"
      ? createIsolatedUdfExecutor({
          schema: normalizedSchema,
          modules: options.modules,
          workerEntrypointBase: options.workerEntrypointBase,
        })
      : createUdfExecutorRpc(rpcOptions);
  const ConcaveDataService = createConcaveDataServiceRpc(rpcOptions);
  const SyncTransportRpc = createSyncTransportRpc(rpcOptions);
  const bindings = requiredBindings(options);
  const docstore = options.docstore ?? "sqlite";
  const syncShards = options.sync?.shards ?? 1;

  return {
    ConcaveDO: composition.VultroDO,
    SyncDO: composition.VultroSyncDO,
    SyncCoordinatorDO,
    UdfExecutorRpc,
    ConcaveDataService,
    SyncTransportRpc,
    worker: composition.worker,
    runtime: {
      version: 1,
      execution: { strategy: options.execution ?? "inline" },
      storage: {
        docstore,
        blobstore: options.r2 ? "r2" : false,
        search: "local",
        vecstore: options.vectorize ? "vectorize" : "local",
        reads: "primary",
      },
      sync: {
        topology:
          options.sync?.topology ??
          (syncShards > 1 ? "global-manual" : "single"),
        shards: syncShards,
      },
    },
    requiredBindings: bindings,
    wrangler: () => wranglerFragment(bindings),
    checkWrangler: (config) => {
      const messages: string[] = [];
      for (const binding of bindings) {
        const section =
          binding.wranglerSection;
        const names = bindingNames(config, section);
        if (!names.has(binding.binding)) {
          messages.push(
            `Missing ${binding.type} binding "${binding.binding}" (${binding.wranglerSection})`,
          );
        }
      }
      return messages;
    },
  };
}
