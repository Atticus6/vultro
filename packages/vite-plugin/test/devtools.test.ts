import { describe, expect, test } from "bun:test";
import { resolveDevToolsOptions } from "@vultro/devtools/vite";
import { vultro } from "../src/index.ts";

/** Call a plugin hook that Vite types as "function or { handler }". */
function callHook(hook: unknown, ...args: unknown[]): unknown {
  if (typeof hook === "function") return hook(...args);
  if (hook && typeof hook === "object" && "handler" in hook) {
    const handler = (hook as { handler: (...values: unknown[]) => unknown }).handler;
    return handler(...args);
  }
  return undefined;
}

/** Resolved config stub: enough for the merged DevTools hooks. */
function resolvedConfig() {
  return {
    command: "serve",
    mode: "development",
    base: "/",
    root: process.cwd(),
    logger: { info() {}, warn() {}, error() {} },
  };
}

describe("vultro() merges the DevTools overlay", () => {
  test("the option maps boolean / object to hooks", () => {
    expect(resolveDevToolsOptions(undefined)).toEqual({});
    expect(resolveDevToolsOptions(true)).toEqual({});
    expect(resolveDevToolsOptions(false)).toBeNull();
    expect(resolveDevToolsOptions({ position: "top-left" })).toEqual({
      position: "top-left",
    });
  });

  test("one entry in the plugins array is enough", () => {
    const plugin = vultro({ devtools: { position: "top-right" } });
    expect(plugin.name).toBe("vultro:codegen");
    callHook(plugin.configResolved, resolvedConfig());
    const tags = callHook(plugin.transformIndexHtml, "", {}) as Array<{
      attrs: Record<string, string>;
    }>;
    expect(tags).toHaveLength(1);
    // The injected module is the overlay itself (it self-mounts from the query),
    // served by Vite, with the file mtime as a cache buster.
    expect(tags[0]?.attrs.src).toMatch(
      /\/@fs\/.+client\.(ts|js)\?position=top-right(&v=\d+)?$/,
    );
  });

  test("devtools: false injects nothing", () => {
    const plugin = vultro({ devtools: false });
    callHook(plugin.configResolved, resolvedConfig());
    expect(callHook(plugin.transformIndexHtml, "", {})).toEqual([]);
  });
});
