/** 为 Convex 官方 SDK 提供与当前函数执行作用域绑定的函数句柄调用。 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { FunctionReferenceLike } from "./context.ts";

interface Invocation {
  createHandle(reference: FunctionReferenceLike): string;
  globals?: Map<string, unknown>;
}

const scope = new AsyncLocalStorage<Invocation>();
const clock = Date;
let installedGlobals = false;
const prefix = "function://vultro/";
const referencePrefix = "_reference/childComponent/";

/** 解析 SDK 的相对组件引用；组件的模块路径可含子目录。 */
export function resolveComponentReference(reference: string) {
  if (!reference.startsWith(referencePrefix)) return;
  const [componentPath, ...segments] = reference
    .slice(referencePrefix.length)
    .split("/");
  const name = segments.pop();
  if (
    !componentPath ||
    !name ||
    !segments.length ||
    segments.some((value) => !value)
  )
    return;
  return { componentPath, path: `${segments.join("/")}:${name}` };
}

/** 句柄包含已经解析的绝对组件路径，可在重启后供 scheduler 和组件回调解析。 */
export function stringifyFunctionHandle(
  path: string,
  componentPath: string,
): string {
  return (
    prefix + encodeURIComponent(componentPath) + "/" + encodeURIComponent(path)
  );
}

/** 解析 Vultro 发出的句柄；根组件路径为空字符串，与相对根应用引用有区别。 */
export function parseFunctionHandle(reference: string) {
  if (!reference.startsWith(prefix)) return;
  const [component, fn, extra] = reference.slice(prefix.length).split("/");
  if (component === undefined || !fn || extra !== undefined) return;
  return {
    path: decodeURIComponent(fn),
    componentPath: decodeURIComponent(component),
  };
}

/** 将官方 Workflow 对全局对象的临时赋值限制在当前 UDF，而不是整个进程。 */
function isolateWorkflowGlobals(): void {
  if (installedGlobals) return;
  installedGlobals = true;
  for (const key of [
    "Date",
    "Math",
    "console",
    "process",
    "crypto",
    "Crypto",
    "CryptoKey",
    "SubtleCrypto",
  ]) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    if (descriptor && !descriptor.configurable) continue;
    let value = Reflect.get(globalThis, key);
    Object.defineProperty(globalThis, key, {
      configurable: true,
      enumerable: descriptor?.enumerable ?? false,
      get() {
        const globals = scope.getStore()?.globals;
        return globals?.has(key) ? globals.get(key) : value;
      },
      set(next) {
        const globals = scope.getStore()?.globals;
        if (globals) globals.set(key, next);
        else value = next;
      },
    });
  }
}

/** Workflow 还会替换 Date.prototype.constructor，因此每次调用都要有独立原型。 */
function scopedClock(): DateConstructor {
  const scoped = function (...args: unknown[]) {
    return new.target ? Reflect.construct(clock, args, new.target) : clock();
  };
  Object.setPrototypeOf(scoped, clock);
  scoped.prototype = Object.create(clock.prototype, {
    constructor: { value: scoped, writable: true, configurable: true },
  });
  return scoped as unknown as DateConstructor;
}

/** 让 SDK 在当前 query、mutation 或 action 中解析 createFunctionHandle。 */
export function withFunctionHandles<T>(
  createHandle: (reference: FunctionReferenceLike) => string,
  run: () => T,
  isolateGlobals = false,
): T {
  if (isolateGlobals) isolateWorkflowGlobals();
  const runtime = globalThis as typeof globalThis & { Convex?: unknown };
  runtime.Convex ??= {
    async asyncSyscall(operation: string, payload: string): Promise<string> {
      const create = scope.getStore()?.createHandle;
      if (operation !== "1.0/createFunctionHandle" || !create) {
        throw new Error(`Unsupported Convex syscall: ${operation}`);
      }
      const address = JSON.parse(payload) as {
        name?: string;
        reference?: string;
        functionHandle?: string;
      };
      const reference =
        address.functionHandle ?? address.reference ?? address.name;
      if (!reference) throw new Error("Expected a Convex function reference");
      return JSON.stringify(create(reference));
    },
  };
  const globals = isolateGlobals
    ? new Map<string, unknown>([["Date", scopedClock()]])
    : undefined;
  return scope.run({ createHandle, globals }, run);
}
