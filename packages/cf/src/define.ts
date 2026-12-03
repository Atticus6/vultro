import "./quickjs.ts";
/**
 * ============================================================================
 * defineWorker 组合 API
 * ============================================================================
 *
 * 一次返回 Worker 需要的 Durable Object 类、RPC entrypoints、默认导出
 * worker、运行时清单以及 Wrangler 绑定检查。
 *
 * 命名上没有沿用 `@concavejs/runtime-cf` 的 `defineConcave`——本项目不依赖
 * 它，公开 API 不应该借用别人的品牌名。
 *
 * ```ts
 * import { WorkerEntrypoint } from "cloudflare:workers";
 * import { defineWorker } from "@vultro/cf";
 *
 * const composition = defineWorker({
 *   schema,
 *   modules: { messages },
 *   workerEntrypointBase: WorkerEntrypoint,
 * });
 *
 * export const {
 *   RuntimeDO, SyncDO,
 *   UdfExecutorRpc, DataService, SyncTransportRpc,
 * } = worker;
 * export default composition.worker;
 * ```
 */

import { createRuntime } from "./durable-objects.ts";
import {
  createDataServiceRpc,
  createSyncTransportRpc,
  createUdfExecutorRpc,
  type RpcEntrypointBase,
} from "./rpc.ts";
import { createSyncCoordinatorDO } from "./sync-coordinator.ts";
import { createIsolatedUdfExecutor } from "./isolated.ts";
import { readSchema, type SchemaInfo } from "@vultro/core";

type RuntimeOptions = Parameters<typeof createRuntime>[0];

export interface DefineWorkerOptions extends RuntimeOptions {
  /** 生产环境传 `WorkerEntrypoint`；测试环境可省略。 */
  workerEntrypointBase?: RpcEntrypointBase;
  /** 自定义 DO binding 名称。 */
  bindings?: {
    runtimeDO?: string;
    syncDO?: string;
  };
  /** 是否在 wrangler() 中声明 RPC service entrypoints。默认 true。 */
  rpc?: boolean;
  /** UDF 执行策略；isolated 需要 UDF_WORKER / DATA_SERVICE。 */
  execution?: "inline" | "isolated";
}

export interface RequiredBinding {
  binding: string;
  type: "durable_object" | "d1" | "r2" | "vectorize" | "service" | "hyperdrive" | "kv";
  wranglerSection: string;
  className?: string;
}

export interface WranglerFragment {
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

export interface WorkerComposition {
  RuntimeDO: ReturnType<typeof createRuntime>["VultroDO"];
  SyncDO: ReturnType<typeof createRuntime>["VultroSyncDO"];
  SyncCoordinatorDO: ReturnType<typeof createSyncCoordinatorDO>;
  UdfExecutorRpc:
    | ReturnType<typeof createUdfExecutorRpc>
    | ReturnType<typeof createIsolatedUdfExecutor>;
  DataService: ReturnType<typeof createDataServiceRpc>;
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
  requiredBindings: RequiredBinding[];
  wrangler(): WranglerFragment;
  checkWrangler(config: unknown): string[];
}

function requiredBindings(options: DefineWorkerOptions): RequiredBinding[] {
  const doBinding = options.bindings?.runtimeDO ?? "VULTRO_DO";
  const syncBinding = options.bindings?.syncDO ?? "VULTRO_SYNC_DO";
  const bindings: RequiredBinding[] = [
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
  // Hyperdrive / Postgres 需要 Worker binding；MySQL 走 secret 里的连接串，
  // 不需要 Hyperdrive 绑定，不要误报。
  if (options.hyperdrive || options.postgres) {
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
      ["DATA_SERVICE", "DataService"],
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

function wranglerFragment(bindings: RequiredBinding[]): WranglerFragment {
  const fragment: WranglerFragment = {
    compatibility_flags: ["nodejs_compat"],
    durable_objects: { bindings: [] },
    migrations: [
      {
        tag: "v1",
        new_sqlite_classes: [
          "VultroDO",
          "VultroSyncDO",
          ...(bindings.some((binding) => binding.className === "VultroSyncCoordinatorDO")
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
            : binding.binding === "DATA_SERVICE"
              ? "DataService"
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
          ? ((entry as { binding?: unknown; name?: unknown }).binding ??
            (entry as { name?: unknown }).name)
          : undefined,
      )
      .filter((name): name is string => typeof name === "string"),
  );
}

/** 组合一个完整的 Vultro Worker。 */
export function defineWorker(options: DefineWorkerOptions): WorkerComposition {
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
  const DataService = createDataServiceRpc(rpcOptions);
  const SyncTransportRpc = createSyncTransportRpc(rpcOptions);
  const bindings = requiredBindings(options);
  const docstore = options.docstore ?? "sqlite";
  const syncShards = options.sync?.shards ?? 1;

  return {
    RuntimeDO: composition.VultroDO,
    SyncDO: composition.VultroSyncDO,
    SyncCoordinatorDO,
    UdfExecutorRpc,
    DataService,
    SyncTransportRpc,
    worker: composition.worker,
    runtime: {
      version: 1,
      execution: { strategy: options.execution ?? "inline" },
      storage: {
        docstore,
        // `blobs` 可以是任意后端（S3 / 本地磁盘）；只传 `r2` 时仍是 R2。
        blobstore: options.blobs?.kind ?? (options.r2 ? "r2" : false),
        search: "local",
        vecstore: options.vectorize ? "vectorize" : "local",
        reads: "primary",
      },
      sync: {
        topology: options.sync?.topology ?? (syncShards > 1 ? "global-manual" : "single"),
        shards: syncShards,
      },
    },
    requiredBindings: bindings,
    wrangler: () => wranglerFragment(bindings),
    checkWrangler: (config) => {
      const messages: string[] = [];
      for (const binding of bindings) {
        const section = binding.wranglerSection;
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
