import type { DefaultFunctionArgs, FunctionReference } from "convex/server";
import type { AnyFunction, FunctionKind } from "./functions.ts";
import type { AnyValidator } from "./values.ts";

/**
 * ============================================================================
 * 函数注册表 / API 代理
 * ============================================================================
 *
 * Convex 的函数路径格式是 `module:exportName`，例如：
 *
 *   convex/messages.ts 里的 `send`  ->  "messages:send"
 *   convex/chat/rooms.ts 里的 `list` -> "chat/rooms:list"
 *
 * 客户端拿到的 `api.messages.send` 其实是一个带有 `Symbol.for("functionName")`
 * 属性的对象。这里实现同样的代理，保证官方 `convex` 客户端也能正确解析。
 */

const FUNCTION_NAME = Symbol.for("functionName");

export interface RegisteredFunction {
  /** Convex 函数路径，例如 `messages:send`。 */
  path: string;
  /** 模块路径，例如 `messages` 或 `chat/rooms`。 */
  module: string;
  /** 导出名，例如 `send`。 */
  exportName: string;
  kind: FunctionKind;
  isPublic: boolean;
  /** `_system/*` 系统 UDF：只有受信任的 dashboard 请求可以调用。 */
  isSystem: boolean;
  argsValidator?: AnyValidator;
  returnsValidator?: AnyValidator;
  handler: (ctx: never, args: never) => unknown;
  definition: AnyFunction;
}

/**
 * 把任意模块键规范化为 Convex 模块路径。
 *
 * 兼容以下输入：
 * - `../convex/messages.ts`（Vite `import.meta.glob` 的默认形式）
 * - `/abs/path/convex/chat/rooms.ts`
 * - `messages.ts`
 * - `messages`
 *
 * 规则：
 * 1. 如果路径里出现 `convex/`，取它后面的部分；
 * 2. 去掉扩展名 `.ts/.tsx/.js/.jsx/.mjs/.mts`；
 * 3. 去掉末尾的 `/index`，让 `foo/index.ts` 与 `foo.ts` 路径一致；
 * 4. 忽略 `_generated/` 与 `schema` 模块。
 */
export function normalizeModuleName(key: string): string | null {
  let value = key.replaceAll("\\", "/");

  const convexIndex = value.lastIndexOf("/convex/");
  if (convexIndex >= 0) {
    value = value.slice(convexIndex + "/convex/".length);
  } else if (value.startsWith("convex/")) {
    value = value.slice("convex/".length);
  }

  value = value.replace(/\.(mts|mjs|tsx|ts|jsx|js)$/, "");
  while (value.startsWith("./")) value = value.slice(2);
  while (value.startsWith("../")) value = value.slice(3);
  value = value.replace(/^\/+/, "");

  if (value === "schema" || value.startsWith("_generated/") || value === "_generated") {
    return null;
  }
  if (value.endsWith("/index")) value = value.slice(0, -"/index".length);
  return value.length > 0 ? value : null;
}

function kindOf(fn: AnyFunction): FunctionKind | null {
  if (fn.isQuery) return "query";
  if (fn.isMutation) return "mutation";
  if (fn.isAction) return "action";
  if (fn.isHttpAction) return "httpAction";
  return null;
}

/**
 * 函数注册表。
 *
 * 构造时传入一个「模块名 -> 模块命名空间」的对象。模块命名空间通常是
 * `import * as messages from "../convex/messages"` 的结果，也可以是
 * `{ "messages": messages }` 这样的显式映射。
 */
export class FunctionRegistry {
  private readonly functions = new Map<string, RegisteredFunction>();

  constructor(modules: Record<string, unknown>) {
    for (const [rawKey, moduleValue] of Object.entries(modules)) {
      const moduleName = normalizeModuleName(rawKey);
      if (!moduleName) continue;
      this.registerModule(moduleName, moduleValue);
    }
  }

  private registerModule(moduleName: string, moduleValue: unknown): void {
    if (moduleValue == null) return;

    // 有些打包器会把模块包在 `{ default: namespace }` 里。
    const namespace =
      typeof moduleValue === "object" &&
      moduleValue !== null &&
      "default" in moduleValue &&
      Object.keys(moduleValue).length === 1
        ? (moduleValue as { default: unknown }).default
        : moduleValue;

    if (typeof namespace === "function") {
      // 支持 `{ default: fn }` 这种模块默认导出函数的写法；
      // 同时识别 Vite `import.meta.glob()` 的懒加载函数，给出明确提示。
      const fn = namespace as AnyFunction;
      const kind = kindOf(fn);
      if (kind) {
        this.add(moduleName, "default", fn, kind);
        return;
      }
      throw new Error(
        `Module "${moduleName}" is a lazy loader function, not a Convex function. ` +
          `Use import.meta.glob(..., { eager: true }) or explicit imports when creating the runtime.`,
      );
    }

    if (typeof namespace !== "object" || namespace === null) return;

    for (const [exportName, exported] of Object.entries(namespace)) {
      if (typeof exported !== "function") continue;
      const fn = exported as AnyFunction;
      const kind = kindOf(fn);
      if (!kind) continue;
      // 默认导出使用模块路径本身作为函数路径（与 Convex 一致）。
      this.add(moduleName, exportName, fn, kind);
    }
  }

  private add(
    moduleName: string,
    exportName: string,
    definition: AnyFunction,
    kind: FunctionKind,
  ): void {
    // Convex 的默认导出函数路径不带 `:default` 后缀。
    const path = exportName === "default" ? moduleName : `${moduleName}:${exportName}`;
    const registered: RegisteredFunction = {
      path,
      module: moduleName,
      exportName,
      kind,
      isPublic: definition.isPublic !== false && definition.isInternal !== true,
      isSystem: moduleName.startsWith("_system/"),
      argsValidator: definition.argsValidator,
      returnsValidator: definition.returnsValidator,
      handler: definition.handler as RegisteredFunction["handler"],
      definition,
    };
    this.functions.set(path, registered);
    // 官方 dashboard 通过生成的 udfs 引用 default export 时使用
    // `module:default` 形式的路径；为用户模块保留 `module` 的简写，
    // 同时给系统模块注册 `:default` 别名。
    if (moduleName.startsWith("_system/") && exportName === "default") {
      this.functions.set(`${moduleName}:default`, {
        ...registered,
        path: `${moduleName}:default`,
      });
    }
  }

  get(path: string): RegisteredFunction | undefined {
    return this.functions.get(canonicalizePath(path));
  }

  require(path: string, expected?: FunctionKind): RegisteredFunction {
    const fn = this.get(path);
    if (!fn) {
      throw new Error(`Function "${path}" is not registered`);
    }
    if (expected && fn.kind !== expected) {
      throw new Error(
        `Function "${path}" is a ${fn.kind}, but a ${expected} was expected`,
      );
    }
    return fn;
  }

  list(): RegisteredFunction[] {
    return [...this.functions.values()].sort((a, b) => a.path.localeCompare(b.path));
  }

  get size(): number {
    return this.functions.size;
  }
}

/** Convex 客户端可能会传入 `.js` 后缀的路径，这里统一去掉。 */
export function canonicalizePath(path: string): string {
  return path.replace(/\.js(?=$|:)/, "");
}

/** 从函数引用（`api.foo.bar` 或字符串）中取出路径。 */
export function getFunctionName(reference: unknown): string {
  if (typeof reference === "string") return canonicalizePath(reference);
  if (typeof reference === "function") {
    const name = (reference as unknown as Record<PropertyKey, unknown>)[FUNCTION_NAME];
    if (typeof name === "string") return canonicalizePath(name);
  }
  if (typeof reference === "object" && reference !== null) {
    const name = (reference as Record<PropertyKey, unknown>)[FUNCTION_NAME];
    if (typeof name === "string") return canonicalizePath(name);
  }
  throw new Error(
    `Expected a function reference like api.module.function, got ${JSON.stringify(reference)}`,
  );
}

/**
 * 手动创建一个 Convex 函数引用。
 *
 * 运行时对象只携带 `Symbol.for("functionName")`；类型层面则返回官方
 * `FunctionReference`，方便直接传给 `ctx.runQuery` / `ctx.runMutation`
 * 以及官方 Convex 客户端。
 *
 * ```ts
 * ctx.runMutation(makeFunctionReference<"mutation">("messages:send"), { body: "hi" });
 * ```
 */
export function makeFunctionReference<
  Type extends "query" | "mutation" | "action" = any,
  Args extends DefaultFunctionArgs = any,
  Ret = any,
>(path: string): FunctionReference<Type, "public", Args, Ret> {
  return { [FUNCTION_NAME]: path } as unknown as FunctionReference<
    Type,
    "public",
    Args,
    Ret
  >;
}

/**
 * 与 Convex 的 `anyApi` 行为一致的代理：
 * - 任意属性访问都会继续返回代理；
 * - 当框架读取 `Symbol.for("functionName")` 时，才把路径拼出来。
 *
 * 例如 `api.chat.rooms.list` 会得到 `"chat/rooms:list"`。
 */
export function createApiProxy(pathParts: string[] = []): any {
  return new Proxy(
    {},
    {
      get(_target, property) {
        if (typeof property === "string") {
          return createApiProxy([...pathParts, property]);
        }
        if (property === FUNCTION_NAME) {
          if (pathParts.length < 2) {
            throw new Error(
              `API path must look like api.moduleName.functionName, got "${pathParts.join(".")}"`,
            );
          }
          const modulePath = pathParts.slice(0, -1).join("/");
          const exportName = pathParts[pathParts.length - 1]!;
          return exportName === "default" ? modulePath : `${modulePath}:${exportName}`;
        }
        if (property === Symbol.toStringTag) return "FunctionReference";
        return undefined;
      },
    },
  );
}

export const api: any = createApiProxy();
export const internal: any = createApiProxy();
