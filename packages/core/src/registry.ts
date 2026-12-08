import type { DefaultFunctionArgs, FunctionReference } from "convex/server";
import type { AnyFunction, FunctionKind } from "./functions.ts";
import type { AnyValidator } from "./values.ts";

/**
 * ============================================================================
 * Function registry / API proxy
 * ============================================================================
 *
 * Convex function paths use the form `module:exportName`, for example:
 *
 *   `send` in convex/messages.ts  ->  "messages:send"
 *   `list` in convex/chat/rooms.ts -> "chat/rooms:list"
 *
 * The `api.messages.send` a client receives is actually an object carrying a
 * `Symbol.for("functionName")` property. The same proxy is implemented here so the
 * official `convex` client resolves it correctly.
 */

const FUNCTION_NAME = Symbol.for("functionName");
/** Reference path marker for official Convex component references. */
const TO_REFERENCE_PATH = Symbol.for("toReferencePath");
/** Explicit component path marker additionally supported by Vultro. */
export const COMPONENT_PATH = Symbol.for("vultro.componentPath");

export interface RegisteredFunction {
  /** Convex function path, e.g. `messages:send`. */
  path: string;
  /** Module path, e.g. `messages` or `chat/rooms`. */
  module: string;
  /** Export name, e.g. `send`. */
  exportName: string;
  kind: FunctionKind;
  isPublic: boolean;
  /** `_system/*` system UDFs: callable only from trusted dashboard requests. */
  isSystem: boolean;
  argsValidator?: AnyValidator;
  returnsValidator?: AnyValidator;
  handler: (ctx: never, args: never) => unknown;
  definition: AnyFunction;
}

/**
 * Normalize any module key to a Convex module path.
 *
 * Accepts:
 * - `../convex/messages.ts` (the default form produced by Vite `import.meta.glob`)
 * - `/abs/path/convex/chat/rooms.ts`
 * - `messages.ts`
 * - `messages`
 *
 * Rules:
 * 1. If the path contains `convex/`, take the part after it;
 * 2. Strip the `.ts/.tsx/.js/.jsx/.mjs/.mts` extension;
 * 3. Strip a trailing `/index` so `foo/index.ts` and `foo.ts` share a path;
 * 4. Ignore `_generated/` and `schema` modules.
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
 * Function registry.
 *
 * The constructor receives a "module name -> module namespace" object. A module namespace
 * is usually the result of `import * as messages from "../convex/messages"`, or an
 * explicit mapping such as `{ "messages": messages }`.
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

    // Some bundlers wrap modules in `{ default: namespace }`.
    const namespace =
      typeof moduleValue === "object" &&
      moduleValue !== null &&
      "default" in moduleValue &&
      Object.keys(moduleValue).length === 1
        ? (moduleValue as { default: unknown }).default
        : moduleValue;

    if (typeof namespace === "function") {
      // Support the `{ default: fn }` shape for a module whose default export is a
      // function; also detect Vite `import.meta.glob()` lazy loaders and report them
      // clearly.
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
      // Default exports use the module path itself as the function path (matching Convex).
      this.add(moduleName, exportName, fn, kind);
    }
  }

  private add(
    moduleName: string,
    exportName: string,
    definition: AnyFunction,
    kind: FunctionKind,
  ): void {
    // Convex default-export function paths do not carry a `:default` suffix.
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
      // Builders from official `convex/server` put the real handler on `_handler`;
      // calling the function body directly just logs a "should not call directly" warning.
      // Vultro's own builders set both, so preferring `_handler` works with both.
      handler: (definition._handler ??
        definition.handler) as RegisteredFunction["handler"],
      definition,
    };
    this.functions.set(path, registered);
    // The official dashboard references default exports from generated udfs via
    // paths of the form `module:default`; keep the `module` shorthand for user modules
    // while also registering a `:default` alias for system modules.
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

/** Convex clients may send paths with a `.js` suffix; strip it consistently here. */
export function canonicalizePath(path: string): string {
  return path.replace(/\.js(?=$|:)/, "");
}

/** A parsed function reference: function path plus an optional component mount path. */
export interface ResolvedFunctionReference {
  path: string;
  componentPath?: string;
  /**
   * Function handles (`vultro://...`) use absolute component paths from the deployment
   * root. Plain component references (`_reference/childComponent/...`) are relative to
   * the current component.
   */
  rootScoped?: boolean;
}

/** Parses `_reference/childComponent/<mount>/<module...>/<export>`. */
function parseReferencePath(reference: string): ResolvedFunctionReference | undefined {
  const prefix = "_reference/childComponent/";
  if (!reference.startsWith(prefix)) return undefined;
  const parts = reference.slice(prefix.length).split("/").filter(Boolean);
  if (parts.length < 2) return undefined;
  const componentPath = parts[0]!;
  const exportName = parts[parts.length - 1]!;
  const modulePath = parts.slice(1, -1).join("/");
  return {
    // Default exports use the module path in the registry (consistent with createApiProxy).
    path:
      exportName === "default"
        ? modulePath || "default"
        : modulePath
          ? `${modulePath}:${exportName}`
          : exportName,
    componentPath,
  };
}

/**
 * Extract both the function path and component path from a function reference.
 *
 * Supports strings, plain references tagged with `functionName`, and `toReferencePath`
 * references from official Convex components. An empty component path means the current
 * runtime.
 */
export function resolveFunctionReference(reference: unknown): ResolvedFunctionReference {
  if (typeof reference === "string") {
    // Vultro function handle: vultro://<component path>/<function path>; an empty
    // component path means app.
    if (reference.startsWith("vultro://")) {
      const rest = reference.slice("vultro://".length);
      const slash = rest.indexOf("/");
      const namespace = slash === -1 ? rest : rest.slice(0, slash);
      const path = slash === -1 ? "" : rest.slice(slash + 1);
      return {
        path: canonicalizePath(path),
        componentPath: namespace === "" ? undefined : namespace,
        rootScoped: true,
      };
    }
    return { path: canonicalizePath(reference) };
  }
  if (
    typeof reference === "function" ||
    (typeof reference === "object" && reference !== null)
  ) {
    const record = reference as Record<PropertyKey, unknown>;
    const name = record[FUNCTION_NAME];
    if (typeof name === "string") {
      const componentPath = record[COMPONENT_PATH];
      return {
        path: canonicalizePath(name),
        componentPath:
          typeof componentPath === "string" && componentPath !== ""
            ? componentPath
            : undefined,
      };
    }
    const referencePath = record[TO_REFERENCE_PATH];
    if (typeof referencePath === "string") {
      const parsed = parseReferencePath(referencePath);
      if (parsed) return parsed;
    }
  }
  throw new Error(
    `Expected a function reference like api.module.function, got ${JSON.stringify(reference)}`,
  );
}

/** Get the path from a function reference (`api.foo.bar` or a string). */
export function getFunctionName(reference: unknown): string {
  return resolveFunctionReference(reference).path;
}

/** Builds a function reference targeting a component (for tests / internal use). */
export function makeComponentFunctionReference(
  componentPath: string,
  name: string,
): FunctionReference<any, "public"> {
  const ref = makeFunctionReference(name) as unknown as Record<PropertyKey, unknown>;
  ref[COMPONENT_PATH] = componentPath;
  return ref as unknown as FunctionReference<any, "public">;
}

/**
 * Manually create a Convex function reference.
 *
 * At runtime the object only carries `Symbol.for("functionName")`; at the type level it
 * is the official `FunctionReference`, so it can be passed directly to `ctx.runQuery` /
 * `ctx.runMutation` and the official Convex client.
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
 * Proxy with the same behavior as Convex's `anyApi`:
 * - Any property access returns another proxy;
 * - The path is built only when the framework reads `Symbol.for("functionName")`.
 *
 * For example, `api.chat.rooms.list` yields `"chat/rooms:list"`.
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
