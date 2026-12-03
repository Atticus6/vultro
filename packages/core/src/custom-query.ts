import type { QuickJSContext, QuickJSHandle } from "quickjs-emscripten-core";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";

/**
 * Dashboard「Custom query」执行器。
 *
 * 官方 dashboard 允许在 Data 页写一段 `export default query({ handler })`
 * 并直接在部署里执行。Vultro 运行在 Cloudflare Workers，Workers 禁止
 * `eval` / `new Function`，因此这里用 QuickJS（WASM）做沙箱：
 *
 * - 用户代码在 QuickJS 中执行，不能访问宿主全局；
 * - `ctx.db` 通过 host function 回到真实 Runtime 的 transaction；
 * - guest 的 async/await 通过 QuickJS Promise + host job queue 驱动；
 * - 所有执行串行化，避免同时创建大量 WASM 实例。
 *
 * 只暴露只读 API（query / get），与官方 Custom Query 的 query 语义一致。
 */

/**
 * 平台注入的 QuickJS variant。
 *
 * 为什么不在 core 里静态 import 默认 variant：
 * - Cloudflare 必须使用「静态 `?module` wasm」的 variant，且这份 wasm 已经由
 *   `@vultro/cf` 单独打包成资产；如果 core 再静态引入一份完整 QuickJS，
 *   Worker 会把两套实现都带上，体积明显变大。
 * - Bun / Node 可以按需从 node_modules 读取独立 `.wasm` 文件；静态 import
 *   会把 WASM 和 emscripten glue 全部塞进服务器主 bundle。
 *
 * 因此 core 只保存「variant」，真正需要执行 Custom Query 时才通过动态
 * import 加载默认实现；平台适配层可以提前 `setCustomQueryVariant()` 覆盖它。
 */
let customQueryVariant: unknown;

/**
 * 平台适配层注入针对自身 WASM 加载方式优化过的 QuickJS variant。
 * Cloudflare 必须使用静态 `?module` wasm，不能动态实例化字节码。
 */
export function setCustomQueryVariant(variant: unknown): void {
  customQueryVariant = variant;
}

/**
 * 解析当前可用的 QuickJS variant。
 *
 * 优先级：显式注入的 variant > 内置 wasmfile variant。
 * 内置版本用动态 `import()`：Vite 会把它拆成独立 chunk，Cloudflare 构建则
 * 由 `@vultro/vite-plugin` 别名成占位模块（CF 一定会先注入静态 variant）。
 */
async function resolveCustomQueryVariant(): Promise<unknown> {
  if (customQueryVariant) return customQueryVariant;

  // 默认使用「独立 .wasm 文件」的 variant：Bun / Node 可以从 node_modules
  // 读取 wasm 并编译；比单文件版（内嵌 wasm，约 1.4MB）小得多。
  // 动态 import 保证只有第一次执行 Custom Query 时才加载。
  // 通过 `@vultro/core/quickjs-default` 子路径引入，Cloudflare 构建可以把
  // 这个入口整体别名成占位模块，而不影响 `@vultro/cf` 的静态 wasm variant。
  const { loadDefaultQuickJsVariant } = await import("@vultro/core/quickjs-default");
  customQueryVariant = await loadDefaultQuickJsVariant();
  if (!customQueryVariant) {
    throw new Error(
      "Custom query is unavailable: no QuickJS variant was provided by the platform adapter.",
    );
  }
  return customQueryVariant;
}

export interface CustomQueryHost {
  /** 当前 schema 的表名。 */
  tableNames: string[];
  /** 某个表的普通索引字段；不存在时返回 null。 */
  indexFields(table: string, index: string): string[] | null;
  /** 扫描整张表。 */
  scan(table: string): Promise<unknown[]>;
  /** 按文档 ID 读取。 */
  get(id: string): Promise<unknown | null>;
  /** 使用真实 search index 执行全文搜索。 */
  search?(
    table: string,
    index: string,
    field: string,
    term: string,
    filters: Array<{ field: string; value: unknown }>,
  ): Promise<unknown[]>;
  /** 使用真实 Runtime 向量索引执行搜索。 */
  vectorSearch?(
    table: string,
    index: string,
    vector: number[],
    limit: number,
    filters: Array<{
      op: string;
      field?: string;
      value?: unknown;
      clauses?: unknown[];
    }>,
  ): Promise<Array<{ _id: string; _score: number }>>;
  storageGet?(storageId: string): Promise<Uint8Array | null>;
  storageGetUrl?(storageId: string): Promise<string | null>;
  storageGetMetadata?(
    storageId: string,
  ): Promise<{ size: number; contentType?: string } | null>;
}

export interface CustomQueryResult {
  value: unknown;
  logLines: string[];
}

let quickJsModulePromise: Promise<unknown> | undefined;

/** QuickJS WASM 模块较重，进程内只加载一次。 */
function loadQuickJs(): Promise<unknown> {
  quickJsModulePromise ??= resolveCustomQueryVariant().then((variant) =>
    newQuickJSWASMModuleFromVariant(variant as never),
  ) as Promise<unknown>;
  return quickJsModulePromise;
}

let executionQueue: Promise<unknown> = Promise.resolve();

/**
 * 串行执行自定义查询。
 *
 * Custom Query 是人工触发的低频操作；串行化可以限制并发 WASM 实例
 * 数量，避免一次打开多个面板时占满 Worker 内存。
 */
export function executeCustomQuery(
  source: string,
  host: CustomQueryHost,
  args: unknown = {},
): Promise<CustomQueryResult> {
  const run = executionQueue.then(
    () => executeInner(source, host, args),
    () => executeInner(source, host, args),
  );
  executionQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function executeInner(
  source: string,
  host: CustomQueryHost,
  args: unknown,
): Promise<CustomQueryResult> {
  const code = String(source ?? "")
    .trim()
    // 官方 /api/run_test_function 会在源码前加一个虚拟模块 import；
    // QuickJS 不需要它，query / internalQuery 已由宿主注入。
    .replace(
      /import\s*\{[^}]*\}\s*from\s*["']convex:\/_system\/repl\/wrappers\.js["'];?\s*/g,
      "",
    )
    .replace(/exports\.default\s*=/g, "globalThis.__vultroCustomQuery =");
  if (!code) throw new Error("Custom query is empty.");
  if (
    !/export\s+default\s+/.test(code) &&
    !code.includes("globalThis.__vultroCustomQuery")
  ) {
    throw new Error(
      "Custom query must use `export default query({ handler: async (ctx) => { ... } })`.",
    );
  }

  // QuickJS 单文件版在 WorkerGlobalScope 中会读取 self.location.href；
  // Durable Object / workerd 没有 location，补一个稳定的 file URL 即可，
  // WASM 本体是内嵌的，不会真的发起网络请求。
  const runtimeGlobal = globalThis as {
    WorkerGlobalScope?: unknown;
    self?: { location?: unknown };
    location?: unknown;
  };
  if (typeof runtimeGlobal.WorkerGlobalScope !== "undefined" && !runtimeGlobal.location) {
    try {
      runtimeGlobal.location = { href: "file:///vultro-quickjs/" };
      if (!runtimeGlobal.self) runtimeGlobal.self = runtimeGlobal as never;
      runtimeGlobal.self.location = runtimeGlobal.location;
    } catch {
      // 只读环境下忽略；后续会由 QuickJS 报出真实错误。
    }
  }

  const QuickJS = (await loadQuickJs()) as {
    newContext(): QuickJSContext;
  };
  const context = QuickJS.newContext();
  const logLines: string[] = [];
  const startedAt = Date.now();

  // 防止用户代码无限循环；扫描大表本身不计入 guest CPU 时间。
  context.runtime.setMemoryLimit(64 * 1024 * 1024);
  context.runtime.setMaxStackSize(1024 * 1024);
  context.runtime.setInterruptHandler(() => Date.now() - startedAt > 8_000);

  try {
    installGlobals(context, host, logLines, args);
    const evalBootstrap = context.evalCode(
      GUEST_BOOTSTRAP,
      "vultro-custom-query-bootstrap.js",
    );
    unwrap(context, evalBootstrap).dispose();

    const transformed = code.replace(
      /export\s+default\s+/,
      "globalThis.__vultroCustomQuery = ",
    );
    const evalResult = context.evalCode(transformed, "custom-query.js");
    unwrap(context, evalResult).dispose();

    let config = context.getProp(context.global, "__vultroCustomQuery");
    if (context.typeof(config) === "undefined") {
      safeDispose(config);
      const exportsObject = context.getProp(context.global, "exports");
      config = context.getProp(exportsObject, "default");
      safeDispose(exportsObject);
    }
    if (context.typeof(config) !== "object") {
      safeDispose(config);
      throw new Error(
        "`export default query({ handler })` did not evaluate to an object.",
      );
    }
    const handler = context.getProp(config, "handler");
    safeDispose(config);
    if (context.typeof(handler) !== "function") {
      safeDispose(handler);
      throw new Error("Custom query must define a `handler` function.");
    }

    context.setProp(context.global, "__vultroHandler", handler);
    safeDispose(handler);

    const invocation = context.evalCode(
      "globalThis.__vultroHandler(globalThis.ctx, JSON.parse(__vultroArgs))",
      "custom-query-run.js",
    );
    const promiseHandle = unwrap(context, invocation);
    // async handler 的 Promise 需要继续驱动 QuickJS job queue；否则
    // wasm 恢复后 Promise 仍处于 pending，宿主会一直等待。
    const resolvedPromise = context.resolvePromise(promiseHandle);
    const jobPump = setInterval(() => {
      try {
        context.runtime.executePendingJobs();
      } catch {
        // 由 resolvePromise 暴露真实错误。
      }
    }, 1);
    let resolved;
    try {
      resolved = await resolvedPromise;
    } finally {
      clearInterval(jobPump);
    }
    const valueHandle = unwrap(context, resolved);
    const value = context.dump(valueHandle);
    safeDispose(valueHandle);
    safeDispose(promiseHandle);
    return { value: normalizeValue(value), logLines };
  } catch (cause) {
    if (cause instanceof Error && cause.message.includes("interrupted")) {
      throw new Error("Custom query exceeded the 8 second execution limit.");
    }
    throw cause instanceof Error ? cause : new Error(String(cause));
  } finally {
    // 清空 resolvePromise 留下的 Promise job，避免 dispose 时 QuickJS
    // 在仍有 pending reference 的情况下触发 refcount 断言。
    try {
      while (context.runtime.hasPendingJob()) {
        context.runtime.executePendingJobs();
      }
    } catch {
      // 用户代码错误已在上面处理，这里只负责清理。
    }
    context.dispose();
  }
}

/**
 * 把异步 host 函数包装成 QuickJS Promise。
 *
 * 不使用 asyncify 变体，避免同一 wasm 实例只能挂起一次的限制；Promise
 * settle 后主动驱动 QuickJS job queue，让 guest 的 `await` 继续执行。
 */
function promiseHostFunction(
  context: QuickJSContext,
  fn: (...args: QuickJSHandle[]) => Promise<QuickJSHandle>,
): QuickJSHandle {
  return context.newFunction("hostFn", (...args) => {
    const promise = context.newPromise();
    // 参数 handle 只在当前同步回调内有效，因此在返回 Promise 之前先
    // 调用 fn；async fn 的同步前缀会立即读取参数。
    let result: Promise<QuickJSHandle>;
    try {
      result = fn(...args);
    } catch (error) {
      result = Promise.reject(error);
    }
    result
      .then(
        (value) => {
          promise.resolve(value);
        },
        (error) => {
          promise.reject(context.newError(error));
        },
      )
      .finally(() => {
        promise.settled.then(() => {
          context.runtime.executePendingJobs();
        });
      });
    return promise.handle;
  });
}

/** 安装 guest 可访问的 host functions。 */
function installGlobals(
  context: QuickJSContext,
  host: CustomQueryHost,
  logLines: string[],
  args: unknown,
): void {
  const setFn = (name: string, handle: ReturnType<QuickJSContext["newFunction"]>) => {
    context.setProp(context.global, name, handle);
    handle.dispose();
  };

  const queryFactory = context.newFunction("query", (config) => config.dup());
  setFn("query", queryFactory);
  const internalQueryFactory = context.newFunction("internalQuery", (config) =>
    config.dup(),
  );
  setFn("internalQuery", internalQueryFactory);

  setFn(
    "__vultroScan",
    promiseHostFunction(context, async (tableHandle) => {
      const table = context.getString(tableHandle);
      const docs = await host.scan(table);
      return context.newString(serialize(docs));
    }),
  );
  setFn(
    "__vultroGet",
    promiseHostFunction(context, async (idHandle) => {
      const id = context.getString(idHandle);
      const doc = await host.get(id);
      return context.newString(serialize(doc));
    }),
  );

  setFn(
    "__vultroSearch",
    promiseHostFunction(context, async (...args) => {
      if (!host.search) throw new Error("Search indexes are not available.");
      const table = context.getString(args[0]!);
      const index = context.getString(args[1]!);
      const field = context.getString(args[2]!);
      const term = context.getString(args[3]!);
      const filters = JSON.parse(context.getString(args[4]!)) as Array<{
        field: string;
        value: unknown;
      }>;
      const docs = await host.search(table, index, field, term, filters);
      return context.newString(serialize(docs));
    }),
  );

  setFn(
    "__vultroVectorSearch",
    promiseHostFunction(
      context,
      async (tableHandle, indexHandle, vectorHandle, limitHandle, filtersHandle) => {
        if (!host.vectorSearch) throw new Error("Vector search is not available.");
        const table = context.getString(tableHandle);
        const index = context.getString(indexHandle);
        const vectorValue = JSON.parse(context.getString(vectorHandle)) as number[];
        const limitValue = context.getNumber(limitHandle);
        const filters = JSON.parse(context.getString(filtersHandle)) as Array<{
          op: string;
          field?: string;
          value?: unknown;
          clauses?: unknown[];
        }>;
        const results = await host.vectorSearch(
          table,
          index,
          vectorValue,
          limitValue,
          filters,
        );
        return context.newString(serialize(results));
      },
    ),
  );

  setFn(
    "__vultroStorageGet",
    promiseHostFunction(context, async (idHandle) => {
      const id = context.getString(idHandle);
      const bytes = (await host.storageGet?.(id)) ?? null;
      return context.newString(serialize(bytes ? Array.from(bytes) : null));
    }),
  );
  setFn(
    "__vultroStorageGetUrl",
    promiseHostFunction(context, async (idHandle) => {
      const id = context.getString(idHandle);
      const url = (await host.storageGetUrl?.(id)) ?? null;
      return context.newString(serialize(url));
    }),
  );
  setFn(
    "__vultroStorageGetMetadata",
    promiseHostFunction(context, async (idHandle) => {
      const id = context.getString(idHandle);
      const metadata = (await host.storageGetMetadata?.(id)) ?? null;
      return context.newString(serialize(metadata));
    }),
  );

  const indexFieldsHandle = context.newFunction(
    "__vultroIndexFields",
    (tableHandle, indexHandle) => {
      const table = context.getString(tableHandle);
      const index = context.getString(indexHandle);
      return context.newString(serialize(host.indexFields(table, index)));
    },
  );
  setFn("__vultroIndexFields", indexFieldsHandle);

  const logHandle = context.newFunction("__vultroLog", (levelHandle, messageHandle) => {
    const level = context.getString(levelHandle);
    const message = context.getString(messageHandle);
    logLines.push(level === "log" ? message : `[${level}] ${message}`);
  });
  setFn("__vultroLog", logHandle);

  const tablesHandle = context.newString(serialize(host.tableNames));
  context.setProp(context.global, "__vultroTableNames", tablesHandle);
  tablesHandle.dispose();
  const argsHandle = context.newString(serialize(args));
  context.setProp(context.global, "__vultroArgs", argsHandle);
  argsHandle.dispose();
}

/** QuickJS handle 可能已被库内部提前释放，清理时忽略重复 dispose。 */
function safeDispose(handle: { dispose(): void } | null | undefined): void {
  try {
    handle?.dispose();
  } catch {
    // 已释放的 handle 不需要再次清理。
  }
}

/** 把 VM 返回的 DisposableResult 解包成 handle。 */
function unwrap(context: QuickJSContext, result: any): QuickJSHandle {
  if (result.error) {
    const dumped = context.dump(result.error);
    result.error.dispose();
    const message =
      dumped && typeof dumped === "object" && "message" in dumped
        ? String((dumped as { message?: unknown }).message)
        : String(dumped ?? "Custom query failed.");
    throw new Error(message);
  }
  return result.value;
}

/** BigInt/undefined 等值转成 dashboard 可显示的 JSON 结构。 */
function normalizeValue(value: unknown): unknown {
  if (typeof value === "bigint") return Number(value);
  if (value === undefined) return null;
  return value;
}

function serialize(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (typeof item === "bigint") return Number(item);
    return item;
  });
}

const GUEST_BOOTSTRAP = String.raw`
globalThis.__vultroFormat = (value) => {
  if (typeof value === "string") return value;
  try {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? String(value) : encoded;
  } catch {
    return String(value);
  }
};
globalThis.console = {
  log: (...args) => __vultroLog("log", args.map((v) => __vultroFormat(v)).join(" ")),
  info: (...args) => __vultroLog("info", args.map((v) => __vultroFormat(v)).join(" ")),
  warn: (...args) => __vultroLog("warn", args.map((v) => __vultroFormat(v)).join(" ")),
  error: (...args) => __vultroLog("error", args.map((v) => __vultroFormat(v)).join(" ")),
};
globalThis.__vultroTables = JSON.parse(__vultroTableNames);
globalThis.exports = {};

function __vultroUtf8Encode(text) {
  const bytes = [];
  for (let index = 0; index < text.length; index++) {
    let code = text.codePointAt(index);
    if (code > 0xffff) index++;
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
  }
  return new Uint8Array(bytes);
}

function __vultroUtf8Decode(bytes) {
  let text = "";
  for (let index = 0; index < bytes.length;) {
    const first = bytes[index++];
    if (first < 0x80) text += String.fromCharCode(first);
    else if (first < 0xe0) {
      const second = bytes[index++];
      text += String.fromCharCode(((first & 31) << 6) | (second & 63));
    } else if (first < 0xf0) {
      const second = bytes[index++];
      const third = bytes[index++];
      text += String.fromCharCode(((first & 15) << 12) | ((second & 63) << 6) | (third & 63));
    } else {
      const second = bytes[index++];
      const third = bytes[index++];
      const fourth = bytes[index++];
      const code = ((first & 7) << 18) | ((second & 63) << 12) | ((third & 63) << 6) | (fourth & 63);
      text += String.fromCodePoint(code);
    }
  }
  return text;
}

class __VultroBlob {
  constructor(parts, options) {
    const chunks = [];
    let size = 0;
    for (const part of parts || []) {
      const bytes = typeof part === "string" ? __vultroUtf8Encode(part) : part instanceof Uint8Array ? part : new Uint8Array(part);
      chunks.push(bytes);
      size += bytes.length;
    }
    const merged = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    this._bytes = merged;
    this.size = merged.length;
    this.type = (options && options.type ? String(options.type) : "").toLowerCase();
  }
  text() { return Promise.resolve(__vultroUtf8Decode(this._bytes)); }
  arrayBuffer() { return Promise.resolve(this._bytes.buffer.slice(this._bytes.byteOffset, this._bytes.byteOffset + this._bytes.byteLength)); }
  slice(start, end, type) {
    const bytes = this._bytes.slice(start || 0, end === undefined ? this._bytes.length : end);
    return new __VultroBlob([bytes], { type: type === undefined ? this.type : type });
  }
}
globalThis.Blob = __VultroBlob;

function __vultroMakeFilter() {
  const clauses = [];
  const field = (name) => ({ __field: String(name) });
  const compare = (op, left, right) => {
    let name;
    let value;
    if (typeof left === "string" && !(right && right.__field)) {
      // withIndex 的官方写法是 q.eq("author", value)。
      name = left;
      value = right;
    } else if (left && left.__field) {
      name = left.__field;
      value = right;
    } else if (right && right.__field) {
      name = right.__field;
      value = left;
    } else {
      throw new Error("Filter comparisons require q.field(...)");
    }
    const clause = { op, field: name, value };
    clauses.push(clause);
    return clause;
  };
  const q = {
    field,
    eq: (a, b) => compare("eq", a, b),
    neq: (a, b) => compare("neq", a, b),
    lt: (a, b) => compare("lt", a, b),
    lte: (a, b) => compare("lte", a, b),
    gt: (a, b) => compare("gt", a, b),
    gte: (a, b) => compare("gte", a, b),
    and: (...items) => ({ op: "and", clauses: items }),
    or: (...items) => {
      for (const item of items) {
        const index = clauses.indexOf(item);
        if (index >= 0) clauses.splice(index, 1);
      }
      const clause = { op: "or", clauses: items };
      clauses.push(clause);
      return clause;
    },
  };
  return { q, clauses };
}

function __vultroCompare(left, right) {
  if (left === right) return 0;
  if (left === undefined || left === null) return -1;
  if (right === undefined || right === null) return 1;
  if (typeof left === "number" && typeof right === "number") return left - right;
  const a = String(left);
  const b = String(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

function __vultroMatches(doc, clause) {
  if (!clause) return true;
  if (clause.op === "and") return clause.clauses.every((item) => __vultroMatches(doc, item));
  if (clause.op === "or") return clause.clauses.some((item) => __vultroMatches(doc, item));
  const actual = doc[clause.field];
  const expected = clause.value;
  const compared = __vultroCompare(actual, expected);
  if (clause.op === "eq") return compared === 0;
  if (clause.op === "neq") return compared !== 0;
  if (clause.op === "lt") return compared < 0;
  if (clause.op === "lte") return compared <= 0;
  if (clause.op === "gt") return compared > 0;
  if (clause.op === "gte") return compared >= 0;
  return true;
}

class __VultroQuery {
  constructor(table) {
    if (!__vultroTables.includes(table)) {
      throw new Error('Table "' + table + '" is not in this schema.');
    }
    this.table = table;
    this.clauses = [];
    this.indexName = null;
    this.indexFields = [];
    this.searchSpec = null;
    this.orderDirection = "asc";
  }
  withIndex(name, callback) {
    this.indexName = String(name);
    const fields = JSON.parse(__vultroIndexFields(this.table, this.indexName));
    this.indexFields = Array.isArray(fields) ? fields : [];
    if (callback) {
      const filter = __vultroMakeFilter();
      callback(filter.q);
      this.clauses.push(...filter.clauses);
    }
    return this;
  }
  withSearchIndex(name, callback) {
    this.indexName = null;
    this.indexFields = [];
    const spec = { index: String(name), field: null, term: null, filters: [] };
    const builder = {
      search: (field, term) => {
        spec.field = String(field);
        spec.term = String(term);
        return builder;
      },
      eq: (field, value) => {
        spec.filters.push({ field: String(field), value });
        return builder;
      },
    };
    callback(builder);
    if (!spec.field || spec.term === null) {
      throw new Error("withSearchIndex requires search(field, term)");
    }
    this.searchSpec = spec;
    return this;
  }
  filter(callback) {
    const filter = __vultroMakeFilter();
    callback(filter.q);
    this.clauses.push(...filter.clauses);
    return this;
  }
  order(direction) {
    if (direction !== "asc" && direction !== "desc") {
      throw new Error('order() expects "asc" or "desc".');
    }
    this.orderDirection = direction;
    return this;
  }
  async __run(offset, limit) {
    if (this.searchSpec) {
      const docs = JSON.parse(
        await __vultroSearch(
          this.table,
          this.searchSpec.index,
          this.searchSpec.field,
          this.searchSpec.term,
          JSON.stringify(this.searchSpec.filters),
        ),
      );
      const filtered = docs.filter((doc) =>
        this.clauses.every((clause) => __vultroMatches(doc, clause)),
      );
      const start = Math.max(0, offset);
      return filtered.slice(start, limit === Infinity ? undefined : start + limit);
    }
    const docs = JSON.parse(await __vultroScan(this.table));
    const filtered = docs.filter((doc) => this.clauses.every((clause) => __vultroMatches(doc, clause)));
    const fields = (this.indexFields.length ? this.indexFields : ["_creationTime"]).slice();
    if (!fields.includes("_creationTime")) fields.push("_creationTime");
    const direction = this.orderDirection === "desc" ? -1 : 1;
    filtered.sort((a, b) => {
      for (const field of fields) {
        const compared = __vultroCompare(a[field], b[field]);
        if (compared !== 0) return compared * direction;
      }
      return 0;
    });
    const start = Math.max(0, offset);
    return filtered.slice(start, limit === Infinity ? undefined : start + limit);
  }
  get(id) {
    return Promise.resolve(__vultroGet(String(id))).then((json) => JSON.parse(json));
  }
  collect() { return this.__run(0, Infinity); }
  take(count) { return this.__run(0, Math.max(0, Number(count))); }
  first() { return this.__run(0, 1).then((docs) => (docs.length ? docs[0] : null)); }
  unique() {
    return this.collect().then((docs) => {
      if (docs.length !== 1) throw new Error("unique() expected exactly one document, found " + docs.length + ".");
      return docs[0];
    });
  }
  paginate(options) {
    const numItems = Math.max(1, Number(options && options.numItems ? options.numItems : 50));
    const cursor = options && options.cursor ? Number(options.cursor) : 0;
    const offset = Number.isFinite(cursor) ? Math.max(0, cursor) : 0;
    return this.__run(offset, numItems).then((page) => ({
      page,
      isDone: page.length < numItems,
      continueCursor: String(offset + page.length),
    }));
  }
}

globalThis.ctx = {
  db: {
    query(table) { return new __VultroQuery(String(table)); },
    get(id) {
      return Promise.resolve(__vultroGet(String(id))).then((json) => JSON.parse(json));
    },
    normalizeId(_table, id) { return String(id); },
  },
  vectorSearch(table, index, options) {
    const vector = Array.isArray(options && options.vector) ? options.vector.map(Number) : null;
    if (!vector) throw new Error("vectorSearch expects options.vector");
    const limit = Math.max(1, Math.min(256, Number(options.limit || 10)));
    let clauses = [];
    if (options.filter) {
      const filter = __vultroMakeFilter();
      options.filter(filter.q);
      clauses = filter.clauses;
    }
    return Promise.resolve(
      __vultroVectorSearch(
        String(table),
        String(index),
        JSON.stringify(vector),
        limit,
        JSON.stringify(clauses),
      ),
    ).then((json) => JSON.parse(json));
  },
  storage: {
    get(id) {
      return Promise.all([
        __vultroStorageGet(String(id)),
        __vultroStorageGetMetadata(String(id)),
      ]).then(([json, metadataJson]) => {
        const bytes = JSON.parse(json);
        if (bytes === null) return null;
        const metadata = JSON.parse(metadataJson);
        return new __VultroBlob([new Uint8Array(bytes)], {
          type: metadata && metadata.contentType ? metadata.contentType : "",
        });
      });
    },
    getUrl(id) {
      return Promise.resolve(__vultroStorageGetUrl(String(id))).then((json) => JSON.parse(json));
    },
    getMetadata(id) {
      return Promise.resolve(__vultroStorageGetMetadata(String(id))).then((json) => JSON.parse(json));
    },
    store() { throw new Error("ctx.storage.store is not allowed in queries"); },
    delete() { throw new Error("ctx.storage.delete is not allowed in queries"); },
  },
  auth: {
    getUserIdentity() { return Promise.resolve(null); },
  },
};
`;
