import { Database } from "bun:sqlite";
import {
  Runtime,
  createRuntimeGraph,
  getFunctionName,
  type ComponentDefinitionInput,
  setConsoleLogForwarding,
  type RunResult,
  type QueryResult,
} from "@vultro/core";
import { sqliteStore } from "@vultro/docstore-sqlite";
import "@vultro/docstore-sqlite/runtime";
import { installBunWasmFetch } from "./bun-wasm.ts";

/**
 * ============================================================================
 * @vultro/test
 * ============================================================================
 *
 * 一个与 `@concavejs/test` 类似思路、但完全基于 `@vultro/core` 的测试包：
 * - 使用 `bun:sqlite` 的内存数据库，不启动 server / workerd；
 * - 直接复用生产代码的 DocumentStore、Transaction、QueryBuilder、Runtime；
 * - 支持 query / mutation / action、internal 函数、`t.run()`、身份注入；
 * - 每次 `createTestBackend()` 都是完全隔离的后端。
 *
 * 典型用法：
 *
 * ```ts
 * import { describe, expect, test } from "bun:test";
 * import { createTestBackend } from "@vultro/test";
 * import { api } from "../convex/_generated/api";
 * import * as messages from "../convex/messages";
 *
 * describe("messages", () => {
 *   test("send and list", async () => {
 *     const t = createTestBackend({ modules: { "messages.ts": messages } });
 *     try {
 *       await t.mutation(api.messages.send, { body: "hi" });
 *       expect(await t.query(api.messages.list)).toHaveLength(1);
 *     } finally {
 *       await t.close();
 *     }
 *   });
 * });
 * ```
 */

export interface TestIdentity {
  /** 默认 `test-user-N`。 */
  subject?: string;
  /** 默认 `https://vultro-test.example`。 */
  issuer?: string;
  /** 默认 `${issuer}|${subject}`。 */
  tokenIdentifier?: string;
  /** 其它任意 claims（email、name 等）。 */
  [claim: string]: unknown;
}

export interface CreateTestBackendOptions {
  /** 与生产一致：`{ "messages.ts": messages, "schema.ts": schema }`。 */
  modules: Record<string, unknown>;
  /**
   * 可选 schema；不传时会自动从模块映射中寻找 `schema.ts` / `schema`。
   */
  schema?: unknown;
  /** 默认身份；也可以用 `t.withIdentity()` 覆盖。 */
  identity?: TestIdentity;
  /** 每次提交后的回调，方便断言版本号。 */
  onCommit?: (version: number) => void;
  /** 挂载的 Convex components。 */
  components?: Record<string, ComponentDefinitionInput>;
}

export interface TestBackend {
  /** 执行 query；可以调用 internal query（测试调用者受信）。 */
  query<T = unknown>(reference: unknown, args?: Record<string, unknown>): Promise<T>;
  /** 执行 mutation；可以调用 internal mutation。 */
  mutation<T = unknown>(reference: unknown, args?: Record<string, unknown>): Promise<T>;
  /** 执行 action；可以调用 internal action。 */
  action<T = unknown>(reference: unknown, args?: Record<string, unknown>): Promise<T>;
  /** 在真实写事务里执行任意 handler；抛错会回滚。 */
  run<T>(handler: (ctx: any) => T | Promise<T>): Promise<T>;
  /** 返回同一后端、不同身份的视图。 */
  withIdentity(identity: TestIdentity): TestBackend;
  /** 关闭内存数据库；可重复调用。 */
  close(): Promise<void>;
  /** 高级用法：直接访问运行时。 */
  readonly runtime: Runtime;
  /** 高级用法：直接访问 bun:sqlite。 */
  readonly db: Database;
}

/** 自增测试身份编号，保证未显式提供 subject 时彼此不同。 */
let identityCounter = 0;

/**
 * 规范化测试身份。
 *
 * 与 Concave 的测试包思路一致：缺省 issuer/subject 会补默认值，
 * `tokenIdentifier` 使用 `issuer|subject` 形式。
 */
export function normalizeTestIdentity(identity: TestIdentity = {}): TestIdentity {
  const issuer = identity.issuer ?? "https://vultro-test.example";
  const subject = identity.subject ?? `test-user-${++identityCounter}`;
  return {
    ...identity,
    issuer,
    subject,
    tokenIdentifier: identity.tokenIdentifier ?? `${issuer}|${subject}`,
  };
}

/**
 * 创建一个独立的内存后端。
 *
 * 每个 backend 拥有自己的 `bun:sqlite` 内存数据库和 Runtime 实例，
 * 因此测试之间不会互相污染。
 */
export function createTestBackend(options: CreateTestBackendOptions): TestBackend {
  // 测试默认不转发函数日志：预期失败场景的堆栈会刷屏，logLines 仍然可用。
  // 需要查看真实日志时运行 `VULTRO_TEST_LOGS=1 bun test`。
  setConsoleLogForwarding(process.env.VULTRO_TEST_LOGS === "1");
  // 让依赖 WASM 的 npm 包（Convex Auth 的密码组件）在 bun test 下也能加载。
  installBunWasmFetch();
  if (!options || typeof options.modules !== "object" || options.modules === null) {
    throw new Error("createTestBackend requires a `modules` object");
  }

  const db = new Database(":memory:");
  const runtime = createRuntimeGraph({
    sql: createSqlExecutor(db),
    schema: extractSchema(options.modules, options.schema),
    modules: options.modules,
    components: options.components,
    docStore: sqliteStore(),
    onCommit: options.onCommit,
  });

  let closed = false;
  const baseIdentity = options.identity ? normalizeTestIdentity(options.identity) : undefined;

  const view = (identity: TestIdentity | undefined): TestBackend => {
    const assertOpen = () => {
      if (closed) throw new Error("Test backend is closed");
    };

    return {
      async query<T = unknown>(reference: unknown, args: Record<string, unknown> = {}) {
        assertOpen();
        const result = await runtime.runQuery(getFunctionName(reference), args, {
          identity,
        });
        return result.result as T;
      },
      async mutation<T = unknown>(reference: unknown, args: Record<string, unknown> = {}) {
        assertOpen();
        const result = await runtime.runMutation(getFunctionName(reference), args, {
          identity,
        });
        return result.result as T;
      },
      async action<T = unknown>(reference: unknown, args: Record<string, unknown> = {}) {
        assertOpen();
        const result = await runtime.runAction(getFunctionName(reference), args, {
          identity,
        });
        return result.result as T;
      },
      async run<T>(handler: (ctx: any) => T | Promise<T>) {
        assertOpen();
        const result = await runtime.runDirect(handler, { identity });
        return result.result;
      },
      withIdentity(next: TestIdentity) {
        return view(normalizeTestIdentity(next));
      },
      async close() {
        if (closed) return;
        closed = true;
        db.close();
      },
      runtime,
      db,
    };
  };

  return view(baseIdentity);
}

/** `createTestBackend` 的别名，便于按产品名书写。 */
export const createTestVultro = createTestBackend;

/** `createTestBackend` 的别名，便于从 Concave/Convex 测试迁移。 */
export const createTestRuntime = createTestBackend;

/** 返回类型别名，方便在测试 helper 中标注。 */
export type { RunResult, QueryResult };
export { installBunWasmFetch };
export {
  componentsManifestPath,
  loadComponentsFromManifest,
  type ComponentManifestEntry,
} from "./components.ts";

/**
 * 内存 SQLite 适配器。
 *
 * 与 `@vultro/core` 的 SqlExecutor 结构一致；这里不导入 core 的内部类型，
 * 让测试包只依赖公共 API。
 */
function createSqlExecutor(db: Database) {
  return {
    exec<T = Record<string, unknown>>(
      sqlText: string,
      ...params: Array<string | number | null>
    ): T[] {
      const head = sqlText.trimStart().slice(0, 10).toLowerCase();
      if (head.startsWith("select") || head.startsWith("with") || head.startsWith("pragma")) {
        return db.query(sqlText).all(...(params as never[])) as T[];
      }
      db.run(sqlText, ...(params as never[]));
      return [];
    },
  };
}

/**
 * 从模块映射中提取 schema。
 *
 * 支持：
 * - 显式 `schema` 参数；
 * - `"schema.ts": schema`；
 * - `"schema.ts": { default: schema }`；
 * - `"../convex/schema.ts": schema`。
 */
function extractSchema(modules: Record<string, unknown>, explicit: unknown): unknown {
  if (explicit !== undefined) return explicit;
  for (const [key, value] of Object.entries(modules)) {
    const file = key.replaceAll("\\", "/").split("/").pop() ?? "";
    if (file !== "schema" && !/^schema\.(ts|tsx|js|jsx|mjs|mts)$/.test(file)) {
      continue;
    }
    if (typeof value === "function") {
      throw new Error(
        `Schema module "${key}" is a lazy loader; import it eagerly or pass the \`schema\` option.`,
      );
    }
    if (value && typeof value === "object" && "default" in value) {
      return (value as { default: unknown }).default;
    }
    return value;
  }
  return undefined;
}
