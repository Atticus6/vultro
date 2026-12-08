import { describe, expect, test } from "bun:test";
import { mutation, query } from "../src/functions.ts";
import {
  FunctionRegistry,
  createApiProxy,
  getFunctionName,
  makeFunctionReference,
  normalizeModuleName,
} from "../src/registry.ts";

describe("module paths and function registry", () => {
  test("normalizeModuleName handles glob keys, extensions and index", () => {
    expect(normalizeModuleName("../convex/messages.ts")).toBe("messages");
    expect(normalizeModuleName("/abs/app/convex/chat/rooms.ts")).toBe("chat/rooms");
    expect(normalizeModuleName("convex/chat/rooms/index.ts")).toBe("chat/rooms");
    expect(normalizeModuleName("messages.ts")).toBe("messages");
    expect(normalizeModuleName("convex/schema.ts")).toBeNull();
    expect(normalizeModuleName("convex/_generated/api.ts")).toBeNull();
  });

  test("registers query / mutation and generates module:export paths", () => {
    const registry = new FunctionRegistry({
      "../convex/messages.ts": {
        send: mutation({ args: {}, handler: async () => null }),
        list: query({ args: {}, handler: async () => [] }),
        helper: () => "not a convex function",
      },
    });
    expect(registry.list().map((fn) => fn.path)).toEqual([
      "messages:list",
      "messages:send",
    ]);
    expect(registry.require("messages:send", "mutation").kind).toBe("mutation");
    expect(() => registry.require("messages:send", "query")).toThrow(/mutation/);
    expect(() => registry.require("messages:missing")).toThrow(/not registered/);
  });

  test("a default export uses the module path itself", () => {
    const registry = new FunctionRegistry({
      "convex/defaults.ts": {
        default: query({ args: {}, handler: async () => 1 }),
      },
    });
    expect(registry.get("defaults")?.kind).toBe("query");
  });

  test("a lazily loaded module gives a clear error", () => {
    expect(
      () =>
        new FunctionRegistry({
          "convex/messages.ts": () => import("../src/functions.ts"),
        }),
    ).toThrow(/lazy loader/);
  });

  test("the api proxy generates function references identical to Convex", () => {
    const api = createApiProxy();
    expect(getFunctionName(api.messages.send)).toBe("messages:send");
    expect(getFunctionName(api.chat.rooms.list)).toBe("chat/rooms:list");
    expect(getFunctionName(makeFunctionReference("messages:send"))).toBe("messages:send");
    expect(getFunctionName("messages:list")).toBe("messages:list");
  });
});
