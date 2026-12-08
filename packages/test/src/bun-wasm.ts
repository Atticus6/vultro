/**
 * Bun WASM compatibility shim for the test environment.
 *
 * `bun test` loads source files through Bun directly, without Vite. Some
 * packages (such as `password-hash-wasm`, used by Convex Auth) do
 * `import wasm from "./xxx_bg.wasm"`; Bun resolves that to an absolute path
 * string and the library's later `fetch(path)` fails. This shim serves local
 * `.wasm` paths through `Bun.file()` and returns a standard `Response`.
 *
 * `createTestBackend()` installs it automatically; tests that drive Runtime
 * directly can call it themselves.
 */

let installed = false;

/** Idempotently installs the shim; repeated calls only wrap fetch once. */
export function installBunWasmFetch(): void {
  if (installed) return;
  if (typeof Bun === "undefined" || typeof globalThis.fetch !== "function") return;
  installed = true;
  const originalFetch = globalThis.fetch;

  const wrappedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const target =
      typeof input === "string" ? input : input instanceof URL ? input.href : undefined;
    if (
      target &&
      target.endsWith(".wasm") &&
      (target.startsWith("file:") || target.startsWith("/"))
    ) {
      const file = Bun.file(target);
      if (await file.exists()) return new Response(file);
    }
    return await originalFetch(input, init);
  }) as typeof fetch;
  // Keep extra methods on the native fetch (such as Bun's preconnect).
  for (const key of Object.getOwnPropertyNames(originalFetch)) {
    const descriptor = Object.getOwnPropertyDescriptor(originalFetch, key);
    if (!descriptor) continue;
    try {
      Object.defineProperty(wrappedFetch, key, descriptor);
    } catch {
      // Some built-in properties are not redefinable; ignore those.
    }
  }
  globalThis.fetch = wrappedFetch;
}
