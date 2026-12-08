/**
 * ============================================================================
 * Isolated UDF executor
 * ============================================================================
 *
 * In isolated execution the UDF code runs in a separate Worker entrypoint
 * (`UdfExecutorRpc`) and cannot access RuntimeDO's SQLite directly. This module
 * provides a remote DocumentStore:
 *
 * - `getAsync` / `scanAsync` → DATA_SERVICE.storeGet / storeScan;
 * - `commitAsync` → DATA_SERVICE.storeCommit;
 * - search / vector → DATA_SERVICE.storeSearch / storeVector.
 *
 * The Runtime still uses the real QueryBuilder / Transaction / schema validation; only
 * the underlying storage is reached over the network. Internal services
 * (scheduler/cron/storage) are not persisted during isolated execution for now.
 */

import type { Doc, PendingWrite } from "@vultro/core";
import type { D1AsyncStoreLike } from "@vultro/core";
import type {
  SchemaInfo,
  SearchIndexInfo,
  TableInfo,
  VectorIndexInfo,
} from "@vultro/core";
import { Runtime } from "@vultro/core";
import type { SqlExecutor } from "@vultro/core";
import type { RuntimeEnv } from "./platform.ts";
import { PlainRpcEntrypoint, type RpcEntrypointBase } from "./rpc.ts";

const noopSql: SqlExecutor = {
  exec: (sql: string) => {
    const head = sql.trimStart().slice(0, 6).toLowerCase();
    // DDL / SELECT are allowed as initialization placeholders for the Runtime; real
    // data writes must go through DATA_SERVICE, and local scheduler / storage writes
    // must fail loudly so that isolated execution never silently loses data.
    if (
      ["insert", "update", "delete"].includes(head) &&
      !sql.includes("_vultro_execution_logs")
    ) {
      throw new Error(
        "Local SQLite writes are not available in isolated UDF execution; use DATA_SERVICE",
      );
    }
    return [];
  },
  transactionSync: <T>(fn: () => T): T => fn(),
};

/** Data interface exposed by DATA_SERVICE to the isolated UDF worker. */
export interface IsolatedDataServiceLike {
  storeGet(table: string, id: string): Promise<Doc | null>;
  storeScan(table: string): Promise<Doc[]>;
  storeCommit(
    writes: PendingWrite[],
    timestamp: number,
  ): Promise<{ version?: number } | void>;
  storeSearch(
    table: string,
    index: string,
    tokens: string[],
    filters: Array<{ field: string; valueJson: string }>,
  ): Promise<string[] | null>;
  storeVector(
    table: string,
    index: string,
  ): Promise<Array<{ docId: string; vector: number[]; bytes: number }> | null>;
  storageStore(data: string, contentType?: string): Promise<string>;
  storageGet(storageId: string): Promise<string | null>;
  storageGetMetadata(
    storageId: string,
  ): Promise<{ size: number; contentType?: string } | null>;
  storageGetUrl(storageId: string): Promise<string | null>;
  storageDelete(storageId: string): Promise<void>;
  storageGenerateUploadUrl(): Promise<string>;
  schedulerRunAt(
    runAt: number,
    path: string,
    argsJson: string,
    kind: "mutation" | "action",
    id?: string,
  ): Promise<string>;
  schedulerCancel(id: string): Promise<void>;
}

/** Async document store that reaches RuntimeDO through DATA_SERVICE. */
export class RemoteDocumentStore implements D1AsyncStoreLike {
  readonly isAsync = true;
  private commitTimestamp = Date.now();

  constructor(
    private readonly schema: SchemaInfo,
    private readonly service: IsolatedDataServiceLike,
  ) {
    // Isolated execution has no local DocumentStore.initialize(); assign stable table
    // numbers in schema order so document ID encoding matches the main Runtime.
    schema.order.forEach((name, index) => {
      const table = schema.tables.get(name);
      if (table && table.number === 0) table.number = index + 1;
    });
  }

  get commitTs(): number {
    return this.commitTimestamp;
  }

  nextCommitTs(): number {
    this.commitTimestamp = Math.max(this.commitTimestamp + 1, Date.now());
    return this.commitTimestamp;
  }

  getTable(name: string): TableInfo {
    const table = this.schema.tables.get(name);
    if (!table) throw new Error(`Table "${name}" is not in this schema`);
    return table;
  }

  findTable(name: string): TableInfo | undefined {
    return this.schema.tables.get(name);
  }

  getTableByNumber(number: number): TableInfo | undefined {
    for (const table of this.schema.tables.values()) {
      if (table.number === number) return table;
    }
    return undefined;
  }

  async getAsync(table: TableInfo, id: string): Promise<Doc | null> {
    return this.service.storeGet(table.name, id);
  }

  async scanAsync(table: TableInfo): Promise<Doc[]> {
    return this.service.storeScan(table.name);
  }

  async commitAsync(writes: Iterable<PendingWrite>, timestamp: number): Promise<void> {
    const result = await this.service.storeCommit([...writes], timestamp);
    const version = (result as { version?: number } | undefined)?.version;
    this.commitTimestamp = Math.max(this.commitTimestamp, Number(version ?? timestamp));
  }

  async searchDocIds(
    table: TableInfo,
    index: SearchIndexInfo,
    tokens: string[],
    filters: Array<{ field: string; valueJson: string }>,
  ): Promise<Set<string> | null> {
    const ids = await this.service.storeSearch(table.name, index.name, tokens, filters);
    return ids === null ? null : new Set(ids);
  }

  async vectorEntries(
    table: TableInfo,
    index: VectorIndexInfo,
  ): Promise<Array<{ docId: string; vector: number[]; bytes: number }> | null> {
    return this.service.storeVector(table.name, index.name);
  }

  async load(): Promise<void> {}
  async flush(): Promise<void> {}
  documentCount(): number {
    return 0;
  }
}

export interface IsolatedUdfExecutorOptions {
  schema: SchemaInfo;
  modules: Record<string, unknown>;
  /** Service binding name; defaults to DATA_SERVICE. */
  dataServiceBinding?: string;
  /** Pass WorkerEntrypoint in production. */
  workerEntrypointBase?: RpcEntrypointBase;
}

/**
 * Public contract of IsolatedUdfExecutor.
 *
 * The factory returns an anonymous class; declaring the public methods explicitly keeps
 * private fields out of the generated `.d.ts` (TS4094) and pins the published package to
 * exposing only the execution entry points.
 */
export interface IsolatedUdfExecutorInstance {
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

/** Runs query / mutation / action inside the isolated Worker entrypoint. */
export function createIsolatedUdfExecutor(
  options: IsolatedUdfExecutorOptions,
): new (ctx: unknown, env: RuntimeEnv) => IsolatedUdfExecutorInstance {
  const dataServiceBinding = options.dataServiceBinding ?? "DATA_SERVICE";
  const base = (options.workerEntrypointBase ?? PlainRpcEntrypoint) as unknown as new (
    ctx: unknown,
    env: RuntimeEnv,
  ) => PlainRpcEntrypoint;

  return class IsolatedUdfExecutor extends base {
    private runtime?: Runtime;

    private getRuntime(): Runtime {
      if (this.runtime) return this.runtime;
      const service = this.env[dataServiceBinding] as IsolatedDataServiceLike | undefined;
      if (!service) {
        throw new Error(`Missing isolated data service binding "${dataServiceBinding}"`);
      }
      const store = new RemoteDocumentStore(options.schema, service);
      this.runtime = new Runtime({
        sql: noopSql,
        schema: options.schema,
        modules: options.modules,
        store: store as never,
        backend: "d1",
        remote: {
          storage: {
            get: async (storageId) => {
              const data = await service.storageGet(storageId);
              return data === null ? null : decodeBase64(data);
            },
            getUrl: (storageId) => service.storageGetUrl(storageId),
            getMetadata: (storageId) => service.storageGetMetadata(storageId),
            generateUploadUrl: () => service.storageGenerateUploadUrl(),
            delete: (storageId) => service.storageDelete(storageId),
            store: (bytes, options) =>
              service.storageStore(encodeBase64(bytes), options?.contentType),
          },
          scheduler: {
            runAt: (runAt, path, args, kind, id) =>
              service.schedulerRunAt(runAt, path, JSON.stringify(args), kind, id),
            cancel: (id) => service.schedulerCancel(id),
          },
        },
      });
      return this.runtime;
    }

    private async run(
      kind: "query" | "mutation" | "action",
      path: string,
      args: Record<string, unknown>,
      identity?: unknown,
    ): Promise<unknown> {
      const runtime = this.getRuntime();
      if (kind === "query") {
        const result = await runtime.runPublicQuery(path, args, { identity });
        return { status: "success", value: result.result, logLines: result.logLines };
      }
      if (kind === "mutation") {
        const result = await runtime.runPublicMutation(path, args, { identity });
        return {
          status: "success",
          value: result.result,
          version: result.version,
          logLines: result.logLines,
        };
      }
      const result = await runtime.runPublicAction(path, args, { identity });
      return { status: "success", value: result.result, logLines: result.logLines };
    }

    async query(path: string, argsJson = "{}", identityJson?: string) {
      return this.run("query", path, parseArgs(argsJson), parseIdentity(identityJson));
    }

    async mutation(path: string, argsJson = "{}", identityJson?: string) {
      return this.run("mutation", path, parseArgs(argsJson), parseIdentity(identityJson));
    }

    async action(path: string, argsJson = "{}", identityJson?: string) {
      return this.run("action", path, parseArgs(argsJson), parseIdentity(identityJson));
    }

    async execute(
      kind: "query" | "mutation" | "action",
      path: string,
      argsJson = "{}",
      identityJson?: string,
    ) {
      return this.run(kind, path, parseArgs(argsJson), parseIdentity(identityJson));
    }
  };
}

function parseArgs(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function parseIdentity(value: string | undefined): unknown {
  if (!value) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}
