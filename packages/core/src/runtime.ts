import {
  DocumentStore,
  QueryBuilder,
  Transaction,
  type Doc,
} from "./database.ts";
import { decodeDocumentId } from "./id-codec.ts";
import { readSchema, type SchemaInfo } from "./schema.ts";
import { FunctionRegistry, getFunctionName, type RegisteredFunction } from "./registry.ts";
import type { SqlExecutor } from "./sql.ts";
import {
  isValidator,
  normalizeResult,
  validateDocument,
  validateValue,
  type AnyValidator,
} from "./values.ts";

/**
 * ============================================================================
 * 运行时：函数执行、事务边界、上下文注入
 * ============================================================================
 *
 * 这个文件把「存储层」和「函数注册表」组合成一个可执行的 Convex 后端：
 *
 * - `runQuery`    ：只读，串行执行，保证读到的是一致快照；
 * - `runMutation` ：在事务中执行，成功后原子提交并返回新版本号；
 * - `runAction`   ：可执行任意副作用，通过 ctx 间接调用 query/mutation。
 *
 * 所有数据库访问都通过一把异步互斥锁串行化。Durable Object 本身是单线程的，
 * 但用户函数里可能出现 `await`，如果不加锁，两个 mutation 的 overlay 会
 * 交错，破坏事务语义。串行化换来了简单且可靠的正确性，适合当前单 DO 的规模。
 */

/** 简单的异步互斥锁：保证同一时刻只有一个数据库任务在执行。 */
class Mutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T> | T): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export interface RuntimeOptions {
  /** SQL 执行器（Durable Object SQLite 或测试用 bun:sqlite）。 */
  sql: SqlExecutor;
  /** `defineSchema()` 的返回值；也可以直接传已归一化的 SchemaInfo。 */
  schema?: unknown;
  /** 模块映射：`{ messages: import * as messages }`。 */
  modules: Record<string, unknown>;
  /** 每次成功提交后的回调，用于通知同步层。 */
  onCommit?: (version: number) => void;
}

export interface RunResult<T = unknown> {
  result: T;
  version: number;
  logLines: string[];
}

export interface QueryResult<T = unknown> {
  result: T;
  logLines: string[];
}

/** 批量 query 的输入；同步层一次广播会复用同一个只读事务。 */
export interface BatchQuery {
  path: string;
  args: Record<string, unknown>;
  /** 只允许公开函数（WebSocket 订阅必须开启）。 */
  publicOnly?: boolean;
}

/** 批量 query 的单条结果。 */
export interface BatchQueryResult {
  path: string;
  ok: boolean;
  result?: unknown;
  error?: unknown;
}

/**
 * 运行时核心。
 *
 * 一个 Durable Object 实例持有一个 Runtime；测试里也可以直接创建。
 */
export class Runtime {
  readonly store: DocumentStore;
  readonly schema: SchemaInfo;
  readonly registry: FunctionRegistry;
  private readonly mutex = new Mutex();
  private readonly onCommit?: (version: number) => void;

  constructor(options: RuntimeOptions) {
    this.schema =
      options.schema &&
      typeof options.schema === "object" &&
      "tables" in options.schema &&
      (options.schema as { tables?: unknown }).tables instanceof Map
        ? (options.schema as SchemaInfo)
        : readSchema(options.schema as Parameters<typeof readSchema>[0]);
    this.registry = new FunctionRegistry(options.modules);
    this.store = new DocumentStore(options.sql, this.schema);
    this.store.initialize();
    this.onCommit = options.onCommit;
  }

  /** 当前最新提交版本号。 */
  get version(): number {
    return this.store.commitTs;
  }

  /**
   * 执行公开 query。HTTP 入口只允许调用公开函数。
   */
  async runPublicQuery(path: string, args: Record<string, unknown>): Promise<QueryResult> {
    const fn = this.registry.require(path, "query");
    this.assertPublic(fn);
    return this.runQuery(path, args);
  }

  /** 执行公开 mutation。 */
  async runPublicMutation(
    path: string,
    args: Record<string, unknown>,
    options: { notify?: boolean } = {},
  ): Promise<RunResult> {
    const fn = this.registry.require(path, "mutation");
    this.assertPublic(fn);
    return this.runMutation(path, args, options);
  }

  /** 执行公开 action。 */
  async runPublicAction(path: string, args: Record<string, unknown>): Promise<QueryResult> {
    const fn = this.registry.require(path, "action");
    this.assertPublic(fn);
    return this.runAction(path, args);
  }

  /**
   * 执行 query。
   *
   * 查询必须是只读的；如果用户在 query 里调用写方法，会在
   * `Transaction.assertWritable` 处直接报错。
   */
  async runQuery(
    path: string,
    args: Record<string, unknown>,
  ): Promise<QueryResult> {
    const fn = this.registry.require(path, "query");
    const decodedArgs = this.prepareArgs(fn, args);

    return this.mutex.run(async () => {
      const tx = new Transaction(this.store, this.store.commitTs, true);
      const result = await this.executeQueryHandler(fn, tx, decodedArgs, path);
      return { result, logLines: [] };
    });
  }

  /**
   * 在一个一致的只读快照里批量执行 query。
   *
   * WebSocket 广播会同时刷新一个连接的所有订阅。如果每条 query 都单独
   * 获取锁，提交可能插在两条 query 之间，客户端会看到“半个事务”的结果。
   * 这里只获取一次锁、只创建一个只读事务，保证同一批结果对应同一个版本。
   */
  async runQueryBatch(queries: BatchQuery[]): Promise<BatchQueryResult[]> {
    return this.mutex.run(async () => {
      const tx = new Transaction(this.store, this.store.commitTs, true);
      const results: BatchQueryResult[] = [];
      for (const query of queries) {
        try {
          const fn = this.registry.require(query.path, "query");
          if (query.publicOnly && !fn.isPublic) {
            throw new Error(
              `Function "${query.path}" is internal and cannot be subscribed from the public API`,
            );
          }
          const args = this.prepareArgs(fn, query.args);
          const result = await this.executeQueryHandler(fn, tx, args, fn.path);
          results.push({ path: query.path, ok: true, result });
        } catch (error) {
          results.push({ path: query.path, ok: false, error });
        }
      }
      return results;
    });
  }

  /**
   * 执行 mutation。
   *
   * - 在互斥锁内分配提交时间戳并创建写事务；
   * - 用户函数成功结束后统一提交；
   * - 用户函数抛错时事务对象直接丢弃，数据库不会留下任何写入。
   */
  async runMutation(
    path: string,
    args: Record<string, unknown>,
    options: { notify?: boolean } = {},
  ): Promise<RunResult> {
    const fn = this.registry.require(path, "mutation");
    const decodedArgs = this.prepareArgs(fn, args);

    return this.mutex.run(async () => {
      const commitTs = this.store.nextCommitTs();
      const tx = new Transaction(this.store, commitTs, false);
      const result = await this.executeMutationHandler(fn, tx, decodedArgs, path);
      tx.commit();
      if (options.notify !== false) this.onCommit?.(commitTs);
      return { result, version: commitTs, logLines: [] };
    });
  }

  /**
   * 执行 action。
   *
   * Action 不持有事务，也不保证原子性；它通过 ctx.runMutation 触发
   * 一个或多个独立事务。这与 Convex 的 action 语义一致。
   */
  async runAction(path: string, args: Record<string, unknown>): Promise<QueryResult> {
    const fn = this.registry.require(path, "action");
    const decodedArgs = this.prepareArgs(fn, args);
    const ctx = this.createActionContext(path, decodedArgs);
    const result = normalizeResult(await fn.handler(ctx as never, decodedArgs as never));
    this.validateReturn(fn, result);
    return { result, logLines: [] };
  }

  // --------------------------------------------------------------------------
  // 事务内部的嵌套调用
  // --------------------------------------------------------------------------

  /**
   * mutation 内部调用 query：复用同一个事务，因此能看到未提交的写入。
   * 不重新获取互斥锁，避免死锁。
   */
  async runQueryInTransaction(
    tx: Transaction,
    path: string,
    args: Record<string, unknown>,
    _callerPath: string,
  ): Promise<unknown> {
    const fn = this.registry.require(path, "query");
    const decodedArgs = this.prepareArgs(fn, args);
    // 嵌套 query 的 `ctx.meta.getFunctionName()` 应该返回它自己的路径，
    // 而不是调用者的路径。
    return this.executeQueryHandler(fn, tx, decodedArgs, fn.path);
  }

  /**
   * mutation 内部调用 mutation：共享事务，最终一起提交。
   */
  async runMutationInTransaction(
    tx: Transaction,
    path: string,
    args: Record<string, unknown>,
    _callerPath: string,
  ): Promise<unknown> {
    const fn = this.registry.require(path, "mutation");
    const decodedArgs = this.prepareArgs(fn, args);
    return this.executeMutationHandler(fn, tx, decodedArgs, fn.path);
  }

  // --------------------------------------------------------------------------
  // 执行器细节
  // --------------------------------------------------------------------------

  private async executeQueryHandler(
    fn: RegisteredFunction,
    tx: Transaction,
    args: Record<string, unknown>,
    callerPath: string,
  ): Promise<unknown> {
    const ctx = this.createQueryContext(tx, callerPath);
    const result = normalizeResult(await fn.handler(ctx as never, args as never));
    this.assertNotQueryBuilder(result);
    this.validateReturn(fn, result);
    return result;
  }

  private async executeMutationHandler(
    fn: RegisteredFunction,
    tx: Transaction,
    args: Record<string, unknown>,
    callerPath: string,
  ): Promise<unknown> {
    const ctx = this.createMutationContext(tx, callerPath);
    const result = normalizeResult(await fn.handler(ctx as never, args as never));
    this.assertNotQueryBuilder(result);
    this.validateReturn(fn, result);
    return result;
  }

  /** 供 `v.id(tableName)` 校验使用：把表名解析成稳定表号。 */
  private get validationContext() {
    return {
      tableNumber: (tableName: string) => this.store.findTable(tableName)?.number,
    };
  }

  private prepareArgs(
    fn: RegisteredFunction,
    args: Record<string, unknown> | undefined,
  ): Record<string, unknown> {
    const value = args ?? {};
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error(`Function "${fn.path}" expects an object of arguments`);
    }
    validateValue(fn.argsValidator, value, `${fn.path} arguments`, this.validationContext);
    return value;
  }

  private validateReturn(fn: RegisteredFunction, result: unknown): void {
    if (!fn.returnsValidator) return;
    // `v.any()` 是最常见的返回类型；跳过它避免无意义的遍历。
    if (
      isValidator(fn.returnsValidator) &&
      fn.returnsValidator.kind === "any"
    ) {
      return;
    }
    validateValue(
      fn.returnsValidator,
      result,
      `${fn.path} return value`,
      this.validationContext,
    );
  }

  private assertNotQueryBuilder(result: unknown): void {
    if (result instanceof QueryBuilder) {
      throw new Error(
        "Function returned a Query object. Call `.collect()`, `.take(n)`, `.first()`, or `.unique()` before returning.",
      );
    }
  }

  private assertPublic(fn: RegisteredFunction): void {
    if (!fn.isPublic) {
      throw new Error(
        `Function "${fn.path}" is internal and cannot be called from the public API`,
      );
    }
  }

  // --------------------------------------------------------------------------
  // Context 构造
  // --------------------------------------------------------------------------

  private createQueryContext(tx: Transaction, callerPath: string) {
    return {
      db: this.createDatabaseReader(tx),
      auth: this.createAuthContext(),
      runQuery: async (reference: unknown, args?: Record<string, unknown>) =>
        this.runQueryInTransaction(tx, getFunctionName(reference), args ?? {}, callerPath),
      // Convex 的 query ctx 没有 runMutation，这里显式报错，帮助用户尽早发现问题。
      runMutation: () => {
        throw new Error("Mutations cannot be called from a query");
      },
      meta: {
        getFunctionName: () => callerPath,
      },
      storage: this.createUnsupportedStorage("ctx.storage"),
      scheduler: this.createUnsupportedScheduler(),
    };
  }

  private createMutationContext(tx: Transaction, callerPath: string) {
    return {
      db: this.createDatabaseWriter(tx),
      auth: this.createAuthContext(),
      runQuery: async (reference: unknown, args?: Record<string, unknown>) =>
        this.runQueryInTransaction(tx, getFunctionName(reference), args ?? {}, callerPath),
      runMutation: async (reference: unknown, args?: Record<string, unknown>) =>
        this.runMutationInTransaction(tx, getFunctionName(reference), args ?? {}, callerPath),
      meta: {
        getFunctionName: () => callerPath,
      },
      storage: this.createUnsupportedStorage("ctx.storage"),
      scheduler: this.createUnsupportedScheduler(),
    };
  }

  private createActionContext(path: string, _args: Record<string, unknown>) {
    return {
      // Action 不能直接访问数据库，只能通过 runQuery / runMutation 间接访问。
      auth: this.createAuthContext(),
      runQuery: async (reference: unknown, args?: Record<string, unknown>) =>
        (await this.runQuery(getFunctionName(reference), args ?? {})).result,
      runMutation: async (reference: unknown, args?: Record<string, unknown>) =>
        (await this.runMutation(getFunctionName(reference), args ?? {})).result,
      runAction: async (reference: unknown, args?: Record<string, unknown>) =>
        (await this.runAction(getFunctionName(reference), args ?? {})).result,
      meta: {
        getFunctionName: () => path,
      },
      storage: this.createUnsupportedStorage("ctx.storage"),
      scheduler: this.createUnsupportedScheduler(),
    };
  }

  private createDatabaseReader(tx: Transaction) {
    const get = (tableOrId: string, maybeId?: string) => {
      const value =
        maybeId === undefined
          ? tx.getById(tableOrId)
          : tx.get(tableOrId, maybeId);
      return Promise.resolve(value);
    };

    return {
      get,
      query: (tableName: string) => new QueryBuilder(tx, tableName),
      normalizeId: (tableName: string, id: string) => {
        try {
          const table = this.store.getTable(tableName);
          const decoded = decodeDocumentId(id);
          return decoded.tableNumber === table.number ? id : null;
        } catch {
          return null;
        }
      },
      system: {
        get,
        query: (tableName: string) => new QueryBuilder(tx, tableName),
        normalizeId: (tableName: string, id: string) => id,
      },
    };
  }

  private createDatabaseWriter(tx: Transaction) {
    const reader = this.createDatabaseReader(tx);

    const insert = (tableName: string, document: Record<string, unknown>) =>
      Promise.resolve(tx.insert(tableName, document));

    // 同时支持 Convex 新版 `patch(id, patch)` 与旧版 `patch(table, id, patch)`。
    const patch = (
      tableOrId: string,
      idOrPatch: string | Record<string, unknown>,
      maybePatch?: Record<string, unknown>,
    ) => {
      if (maybePatch === undefined) {
        const table = this.tableNameForId(tableOrId);
        tx.patch(table, tableOrId, idOrPatch as Record<string, unknown>);
      } else {
        tx.patch(tableOrId, idOrPatch as string, maybePatch);
      }
      return Promise.resolve();
    };

    const replace = (
      tableOrId: string,
      idOrDocument: string | Record<string, unknown>,
      maybeDocument?: Record<string, unknown>,
    ) => {
      if (maybeDocument === undefined) {
        const table = this.tableNameForId(tableOrId);
        tx.replace(table, tableOrId, idOrDocument as Record<string, unknown>);
      } else {
        tx.replace(tableOrId, idOrDocument as string, maybeDocument);
      }
      return Promise.resolve();
    };

    const remove = (tableOrId: string, maybeId?: string) => {
      if (maybeId === undefined) {
        const table = this.tableNameForId(tableOrId);
        tx.delete(table, tableOrId);
      } else {
        tx.delete(tableOrId, maybeId);
      }
      return Promise.resolve();
    };

    return {
      ...reader,
      insert,
      patch,
      replace,
      delete: remove,
    };
  }

  private tableNameForId(id: string): string {
    const decoded = decodeDocumentId(id);
    const table = this.store.getTableByNumber(decoded.tableNumber);
    if (!table) {
      throw new Error(`Document ID belongs to an unknown table (number ${decoded.tableNumber})`);
    }
    return table.name;
  }

  private createAuthContext() {
    return {
      // 当前运行时不做 JWT 验签；身份信息统一返回 null。
      // 需要认证时可以在 VultroDO 层校验 Authorization 后注入 identity。
      getUserIdentity: async () => null,
    };
  }

  private createUnsupportedStorage(name: string) {
    const fail = () => {
      throw new Error(`${name} is not implemented in @vultro/core yet`);
    };
    return {
      getUrl: fail,
      getMetadata: fail,
      generateUploadUrl: fail,
      delete: fail,
      store: fail,
    };
  }

  private createUnsupportedScheduler() {
    const fail = () => {
      throw new Error("ctx.scheduler is not implemented in @vultro/core yet");
    };
    return {
      runAfter: fail,
      runAt: fail,
      cancel: fail,
    };
  }
}

/** 供测试或上层工具使用的文档/校验器类型别名。 */
export type { Doc, AnyValidator, SchemaInfo };

/** 判断一个值是否看起来像 Convex validator（供上层做参数检查）。 */
export function looksLikeValidator(value: unknown): value is AnyValidator {
  return isValidator(value);
}

/** 重新导出文档校验函数，方便单元测试直接验证 schema。 */
export { validateDocument };
