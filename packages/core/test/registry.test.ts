import { describe, expect, test } from "bun:test";
import { mutation, query } from "../src/functions.ts";
import {
  FunctionRegistry,
  createApiProxy,
  getFunctionName,
  makeFunctionReference,
  normalizeModuleName,
} from "../src/registry.ts";

describe("模块路径与函数注册", () => {
  test("normalizeModuleName 处理 glob 键、扩展名与 index", () => {
    expect(normalizeModuleName("../convex/messages.ts")).toBe("messages");
    expect(normalizeModuleName("/abs/app/convex/chat/rooms.ts")).toBe("chat/rooms");
    expect(normalizeModuleName("convex/chat/rooms/index.ts")).toBe("chat/rooms");
    expect(normalizeModuleName("messages.ts")).toBe("messages");
    expect(normalizeModuleName("convex/schema.ts")).toBeNull();
    expect(normalizeModuleName("convex/_generated/api.ts")).toBeNull();
  });

  test("注册 query / mutation，并生成 module:export 路径", () => {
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

  test("默认导出使用模块路径本身", () => {
    const registry = new FunctionRegistry({
      "convex/defaults.ts": {
        default: query({ args: {}, handler: async () => 1 }),
      },
    });
    expect(registry.get("defaults")?.kind).toBe("query");
  });

  test("懒加载模块会给出明确错误", () => {
    expect(
      () =>
        new FunctionRegistry({
          "convex/messages.ts": () => import("../src/functions.ts"),
        }),
    ).toThrow(/lazy loader/);
  });

  test("api 代理生成与 Convex 一致的函数引用", () => {
    const api = createApiProxy();
    expect(getFunctionName(api.messages.send)).toBe("messages:send");
    expect(getFunctionName(api.chat.rooms.list)).toBe("chat/rooms:list");
    expect(getFunctionName(makeFunctionReference("messages:send"))).toBe("messages:send");
    expect(getFunctionName("messages:list")).toBe("messages:list");
  });
});
