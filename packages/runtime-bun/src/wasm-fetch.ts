/**
 * A compatibility layer for Bun's `fetch(file://)`.
 *
 * Why this is needed: some npm packages (for example `password-hash-wasm`, which Convex Auth depends on)
 * does `import wasm from "./xxx_bg.wasm"`; Bun resolves such an import into an
 * **absolute path string** that the library then hands to `fetch()`. Bun's fetch
 * supports neither file:// nor absolute paths, so WASM initialization fails outright.
 *
 * Only "file: URLs or absolute paths ending in .wasm" are intercepted here and read
 * through `Bun.file()` into a `Response` for the library; every other request is handed
 * back to the native fetch untouched, so application code is unaffected.
 *
 * Under a Vite build `@vultro/vite-plugin` inlines `.wasm` as a
 * `WebAssembly.Module`, so this shim mainly serves Bun processes that bypass Vite, such
 * as `bun test` and `apps/custom`.
 */

let installed = false;

/** Idempotent install; repeated calls wrap fetch only once. */
export function installBunWasmFetch(): void {
  if (installed) return;
  if (typeof Bun === "undefined" || typeof globalThis.fetch !== "function") return;
  installed = true;
  const originalFetch = globalThis.fetch;

  const wrappedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const target =
      typeof input === "string" ? input : input instanceof URL ? input.href : undefined;
    if (target && isLocalWasmTarget(target)) {
      const file = Bun.file(target);
      if (await file.exists()) {
        return new Response(file);
      }
    }
    return await originalFetch(input, init);
  }) as typeof fetch;
  // Preserve the extra methods on the native fetch (for example Bun's preconnect).
  for (const key of Object.getOwnPropertyNames(originalFetch)) {
    const descriptor = Object.getOwnPropertyDescriptor(originalFetch, key);
    if (!descriptor) continue;
    try {
      Object.defineProperty(wrappedFetch, key, descriptor);
    } catch {
      // Some built-in properties cannot be redefined; ignoring that is fine.
    }
  }
  globalThis.fetch = wrappedFetch;
}

/** Only handles local WASM files so ordinary requests are unaffected. */
function isLocalWasmTarget(target: string): boolean {
  if (!target.endsWith(".wasm")) return false;
  // Windows drive-absolute paths (C:\... / C:/...) must be intercepted too.
  return (
    target.startsWith("file:") || target.startsWith("/") || /^[A-Za-z]:[\\/]/.test(target)
  );
}
