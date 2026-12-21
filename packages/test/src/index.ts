/**
 * ============================================================================
 * @vultro/test
 * ============================================================================
 *
 * 内存版测试后端：每个 backend 一个 `bun:sqlite` 内存库 + 一个真实 `Engine`，
 * 不需要启动 Nitro / 网络服务，直接在 `bun test` 里跑 query / mutation /
 * action / 事务。
 *
 * 设计参考 vultro 的 `@vultro/test`（以及 Concave 的 `createTestConcave`），
 * 但只依赖 `@vultro/core`：
 *
 * ```ts
 * import { createTestBackend } from "@vultro/test";
 *
 * const t = createTestBackend({
 *   modules: { "todos.ts": todos, "schema.ts": { default: schema } },
 * });
 * await t.mutation("todos:add", { text: "hi" });
 * expect(await t.query("todos:list")).toHaveLength(1);
 * await t.close();
 * ```
 *
 * 创建是同步的（与 vultro 一致）：Engine 在后台初始化，第一次调用方法时 await。
 */

import { Database } from "bun:sqlite";

import {
  Engine,
  type EngineOptions,
  type KeyValueStore,
  type MutationContext,
} from "@vultro/core";

import { BunSqliteDatabase } from "./sqlite.ts";

/** 测试身份；`ctx.auth.getUserIdentity()` 返回它。 */
export interface TestIdentity {
  /** 默认 `test-user-N`。 */
  subject?: string;
  /** 默认 `https://flat-test.example`。 */
  issuer?: string;
  /** 默认 `${issuer}|${subject}`。 */
  tokenIdentifier?: string;
  /** 其它 claim（email / name 等）。 */
  [claim: string]: unknown;
}

/** `createTestBackend()` 的选项。 */
export interface CreateTestBackendOptions extends Pick<
  EngineOptions,
  "adminToken" | "convexAuth" | "initialEnvVars" | "prefix" | "timer"
> {
  /**
   * 模块表，key 可以是 `"messages.ts"`、`"../convex/messages.ts"` 或 `"messages"`。
   *
   * key 会被归一化成模块名（去掉目录与扩展名），与生产环境扫描 `convex/`
   * 得到的名字一致。
   */
  modules: Record<string, unknown>;
  /** 显式 schema；不传时从 `schema` 模块自动发现。 */
  schema?: unknown;
  /** 默认身份；可被 `t.withIdentity()` 覆盖。 */
  identity?: TestIdentity;
  /** 每次成功提交后调用，便于断言版本号。 */
  onCommit?: (version: number) => void;
  /** `convex/http.ts` 的 httpRouter（也可以直接放在 modules.http.default）。 */
  http?: unknown;
  /** `convex/crons.ts` 的 cronJobs() 对象（也可以直接放在 modules.crons.default）。 */
  crons?: unknown;
  /** `convex/convex.config.ts` 挂载的组件。 */
  components?: Record<string, unknown>;
}

/** 测试后端。 */
export interface TestBackend {
  /** 执行 query；internal 函数也可以直接调用（测试调用方受信任）。 */
  query<T = unknown>(
    reference: unknown,
    args?: Record<string, unknown>,
  ): Promise<T>;
  /** 执行 mutation。 */
  mutation<T = unknown>(
    reference: unknown,
    args?: Record<string, unknown>,
  ): Promise<T>;
  /** 执行 action。 */
  action<T = unknown>(
    reference: unknown,
    args?: Record<string, unknown>,
  ): Promise<T>;
  /** 在真实写事务里运行任意 handler；抛错回滚。 */
  run<T>(handler: (ctx: MutationContext) => T | Promise<T>): Promise<T>;
  /** 同一后端、不同身份。 */
  withIdentity(identity: TestIdentity): TestBackend;
  /** 关闭内存数据库；重复调用安全。 */
  close(): Promise<void>;
  /** 引擎初始化完成的 Promise。 */
  readonly ready: Promise<Engine>;
  /** 已完成初始化的引擎（测试里一般不需要直接用）。 */
  readonly runtime: Engine;
  /** 底层 bun:sqlite 数据库（测试里一般不需要直接用）。 */
  readonly db: BunSqliteDatabase;
}

/** 内存 KV（ctx.storage 用）。 */
export class MemoryKv implements KeyValueStore {
  readonly data = new Map<string, unknown>();

  async getItem(key: string): Promise<unknown> {
    return this.data.get(key) ?? null;
  }

  async setItem(key: string, value: unknown): Promise<void> {
    this.data.set(key, value);
  }

  async removeItem(key: string): Promise<void> {
    this.data.delete(key);
  }

  async getItemRaw(key: string): Promise<Uint8Array | string | null> {
    const value = this.data.get(key);
    if (value === undefined) return null;
    return value as Uint8Array | string;
  }

  async setItemRaw(key: string, value: Uint8Array): Promise<void> {
    this.data.set(key, value);
  }

  async getKeys(base = ""): Promise<string[]> {
    return [...this.data.keys()].filter((key) => key.startsWith(base));
  }
}

/** 单调递增，保证默认身份互不相同。 */
let identityCounter = 0;

/** 补齐默认 issuer / subject / tokenIdentifier。 */
export function normalizeTestIdentity(
  identity: TestIdentity = {},
): TestIdentity {
  const issuer = identity.issuer ?? "https://flat-test.example";
  const subject = identity.subject ?? `test-user-${++identityCounter}`;
  return {
    ...identity,
    issuer,
    subject,
    tokenIdentifier: identity.tokenIdentifier ?? `${issuer}|${subject}`,
  };
}

/**
 * 把函数引用归一化成 `"module:export"`。
 *
 * 支持字符串（``api`` Proxy 返回的也是字符串）、`makeFunctionReference()`
 * 的返回值，以及带 `__convexFunctionPath` / `_path` 的对象。
 */
export function getFunctionPath(reference: unknown): string {
  if (typeof reference === "string" && reference.length > 0) return reference;
  if (reference && typeof reference === "object") {
    // 官方 anyApi 引用以 Symbol 携带名称；先读取它，避免把 Proxy 的属性当成路径。
    const official = (reference as Record<PropertyKey, unknown>)[
      Symbol.for("functionName")
    ];
    if (typeof official === "string" && official.includes(":")) return official;
    const record = reference as Record<string, unknown>;
    for (const key of ["__convexFunctionPath", "_path", "path", "name"]) {
      const value = record[key];
      if (typeof value === "string" && value.includes(":")) return value;
    }
  }
  throw new Error(
    'Invalid function reference; pass "module:export" or makeFunctionReference()',
  );
}

/**
 * 创建隔离的内存测试后端。
 *
 * 每次调用都会新建一个 `bun:sqlite` 内存库与 Engine，测试之间不会串数据。
 */
export function createTestBackend(
  options: CreateTestBackendOptions,
): TestBackend {
  if (
    !options ||
    typeof options.modules !== "object" ||
    options.modules === null
  ) {
    throw new Error("createTestBackend requires a `modules` object");
  }

  const modules = normalizeModules(options.modules);
  // `import * as http` / `import * as crons` 的形状是 `{ default: ... }`；
  // 既支持显式选项，也支持直接把整个命名空间塞进 modules。
  const httpDefault = (modules.http as { default?: unknown } | undefined)
    ?.default;
  const cronsDefault = (modules.crons as { default?: unknown } | undefined)
    ?.default;
  const httpRouters =
    options.http !== undefined
      ? [options.http]
      : httpDefault !== undefined
        ? [httpDefault]
        : undefined;
  const crons = options.crons ?? cronsDefault;

  // 先校验并取出 schema，lazy loader 同步抛错时不能留下已创建却无法关闭的数据库。
  const schema = extractSchema(modules, options.schema);
  const db = new BunSqliteDatabase();
  const kv = new MemoryKv();
  const enginePromise = Engine.create({
    adminToken: options.adminToken,
    convexAuth: options.convexAuth,
    initialEnvVars: options.initialEnvVars,
    prefix: options.prefix,
    timer: options.timer,
    database: db,
    kv,
    schema,
    modules: modules as Record<string, Record<string, unknown>>,
    ...(httpRouters ? { httpRouters } : {}),
    ...(crons !== undefined ? { crons } : {}),
    ...(options.components ? { components: options.components } : {}),
  } as Parameters<typeof Engine.create>[0]);
  const baseIdentity = options.identity
    ? normalizeTestIdentity(options.identity)
    : undefined;
  const unsubscribe = options.onCommit
    ? enginePromise
        .then((engine) => engine.onCommit(options.onCommit!))
        // 初始化失败只通过 ready / 方法调用暴露，订阅 Promise 不能变成未处理拒绝。
        .catch(() => () => {})
    : undefined;

  let closed = false;
  let closing: Promise<void> | undefined;
  let engine: Engine | undefined;
  const ready = enginePromise.then((value) => {
    engine = value;
    return value;
  });
  // 避免未处理拒绝：调用方会通过方法拿到同一个错误。
  void ready.catch(() => undefined);

  const view = (identity: TestIdentity | undefined): TestBackend => {
    const assertOpen = () => {
      if (closed) throw new Error("Test backend is closed");
    };
    const resolve = () => ready;

    return {
      async query<T>(reference: unknown, args: Record<string, unknown> = {}) {
        assertOpen();
        const runtime = await resolve();
        return (await runtime.runQuery(getFunctionPath(reference), args, {
          identity,
          allowInternal: true,
        })) as T;
      },
      async mutation<T>(
        reference: unknown,
        args: Record<string, unknown> = {},
      ) {
        assertOpen();
        const runtime = await resolve();
        const result = await runtime.runMutation(
          getFunctionPath(reference),
          args,
          {
            identity,
            allowInternal: true,
          },
        );
        return result.value as T;
      },
      async action<T>(reference: unknown, args: Record<string, unknown> = {}) {
        assertOpen();
        const runtime = await resolve();
        return (await runtime.runAction(getFunctionPath(reference), args, {
          identity,
          allowInternal: true,
        })) as T;
      },
      async run<T>(handler: (ctx: MutationContext) => T | Promise<T>) {
        assertOpen();
        const runtime = await resolve();
        const result = await runtime.run(handler, { identity });
        return result.value;
      },
      withIdentity(next: TestIdentity) {
        return view(normalizeTestIdentity(next));
      },
      close() {
        if (closing) return closing;
        // 立即阻止后续执行调用，同时复用同一个清理 Promise，重复 close 都等待真正释放。
        closed = true;
        closing = (async () => {
          try {
            if (unsubscribe) (await unsubscribe)();
            // 等初始化结束再关库，避免 close() 紧跟 createTestBackend() 时
            // dispose 与 initialize 并发。
            const runtime = engine ?? (await ready.catch(() => undefined));
            runtime?.close();
          } finally {
            await db.dispose();
          }
        })();
        return closing;
      },
      get ready() {
        return ready;
      },
      get runtime() {
        if (!engine) {
          throw new Error(
            "Runtime is not initialized yet; await t.ready or call any backend method first",
          );
        }
        return engine;
      },
      db,
    };
  };

  return view(baseIdentity);
}

/** 产品命名的别名。 */
export const createTestFlat = createTestBackend;
/** 兼容 Concave / Convex 测试习惯的别名。 */
export const createTestRuntime = createTestBackend;

/**
 * 归一化模块 key：去掉 `convex/` 前缀和扩展名，但保留子目录命名空间。
 * `"../convex/admin/messages.ts"` → `"admin/messages"`。
 */
export function normalizeModules(
  modules: Record<string, unknown>,
): Record<string, unknown> {
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(modules)) {
    let path = key.replaceAll("\\", "/").replace(/^\.\//, "");
    const marker = path.lastIndexOf("/convex/");
    if (marker >= 0) path = path.slice(marker + "/convex/".length);
    else if (path.startsWith("convex/")) path = path.slice("convex/".length);
    const name = path.replace(/\.(ts|tsx|js|jsx|mjs|mts|cjs)$/, "");
    if (name) normalized[name] = value;
  }
  return normalized;
}

/** 从模块表里发现 schema（`schema` 模块的 default 或本身）。 */
function extractSchema(
  modules: Record<string, unknown>,
  explicit: unknown,
): unknown {
  if (explicit !== undefined) return explicit;
  const value = modules.schema;
  if (value === undefined) return undefined;
  if (typeof value === "function") {
    throw new Error(
      "Schema module is a lazy loader; import it eagerly or pass the `schema` option",
    );
  }
  if (value && typeof value === "object" && "default" in value) {
    return (value as { default: unknown }).default;
  }
  return value;
}

/** 便于测试里直接拿到 bun:sqlite 类型。 */
export type { Database };
