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
 * A test package inspired by `@concavejs/test` but built entirely on
 * `@vultro/core`:
 * - Uses an in-memory `bun:sqlite` database; no server / workerd process;
 * - Reuses the production DocumentStore, Transaction, QueryBuilder and Runtime;
 * - Supports query / mutation / action, internal functions, `t.run()` and
 *   identity injection;
 * - Every `createTestBackend()` is a fully isolated backend.
 *
 * Typical usage:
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
  /** Defaults to `test-user-N`. */
  subject?: string;
  /** Defaults to `https://vultro-test.example`. */
  issuer?: string;
  /** Defaults to `${issuer}|${subject}`. */
  tokenIdentifier?: string;
  /** Any additional claims (email, name, ...). */
  [claim: string]: unknown;
}

export interface CreateTestBackendOptions {
  /** Same shape as production: `{ "messages.ts": messages, "schema.ts": schema }`. */
  modules: Record<string, unknown>;
  /**
   * Optional schema; when omitted it is discovered from the module map via
   * `schema.ts` / `schema`.
   */
  schema?: unknown;
  /** Default identity; can be overridden with `t.withIdentity()`. */
  identity?: TestIdentity;
  /** Called after every commit, handy for asserting version numbers. */
  onCommit?: (version: number) => void;
  /** Mounted Convex components. */
  components?: Record<string, ComponentDefinitionInput>;
}

export interface TestBackend {
  /** Runs a query; internal queries are allowed (the test caller is trusted). */
  query<T = unknown>(reference: unknown, args?: Record<string, unknown>): Promise<T>;
  /** Runs a mutation; internal mutations are allowed. */
  mutation<T = unknown>(reference: unknown, args?: Record<string, unknown>): Promise<T>;
  /** Runs an action; internal actions are allowed. */
  action<T = unknown>(reference: unknown, args?: Record<string, unknown>): Promise<T>;
  /** Runs an arbitrary handler in a real write transaction; throwing rolls back. */
  run<T>(handler: (ctx: any) => T | Promise<T>): Promise<T>;
  /** Returns a view over the same backend with a different identity. */
  withIdentity(identity: TestIdentity): TestBackend;
  /** Closes the in-memory database; safe to call more than once. */
  close(): Promise<void>;
  /** Advanced: access the runtime directly. */
  readonly runtime: Runtime;
  /** Advanced: access `bun:sqlite` directly. */
  readonly db: Database;
}

/** Monotonic counter so identities without an explicit subject stay distinct. */
let identityCounter = 0;

/**
 * Normalizes a test identity.
 *
 * Same idea as Concave's test package: missing issuer/subject get defaults and
 * `tokenIdentifier` uses the `issuer|subject` form.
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
 * Creates an isolated in-memory backend.
 *
 * Each backend owns its own in-memory `bun:sqlite` database and Runtime
 * instance, so tests never leak state into each other.
 */
export function createTestBackend(options: CreateTestBackendOptions): TestBackend {
  // Tests do not forward function logs by default: stack traces from expected
  // failures would flood the output, and `logLines` stays available. Run
  // `VULTRO_TEST_LOGS=1 bun test` to see real logs.
  setConsoleLogForwarding(process.env.VULTRO_TEST_LOGS === "1");
  // Lets npm packages that depend on WASM (Convex Auth's password component)
  // load under `bun test`.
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

/** Alias for `createTestBackend`, so the product name reads naturally. */
export const createTestVultro = createTestBackend;

/** Alias for `createTestBackend`, to ease migration from Concave/Convex tests. */
export const createTestRuntime = createTestBackend;

/** Re-exported result types, handy for annotating test helpers. */
export type { RunResult, QueryResult };
export { installBunWasmFetch };
export {
  componentsManifestPath,
  loadComponentsFromManifest,
  type ComponentManifestEntry,
} from "./components.ts";

/**
 * In-memory SQLite adapter.
 *
 * Structurally matches `@vultro/core`'s SqlExecutor; core's internal types are
 * not imported here so the test package depends only on public APIs.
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
 * Extracts the schema from the module map.
 *
 * Supports:
 * - an explicit `schema` argument;
 * - `"schema.ts": schema`;
 * - `"schema.ts": { default: schema }`;
 * - `"../convex/schema.ts": schema`.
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
