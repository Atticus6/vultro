import { describe, expect, test } from "bun:test";

import { buildFunctionFolders } from "../src/lib/function-tree";

function fn(moduleName: string, name: string) {
  return {
    path: moduleName + ":" + name,
    component: null,
    moduleName,
    name,
    udfType: "Query",
    visibility: "public",
  };
}

describe("buildFunctionFolders", () => {
  test("groups nested modules by directory and keeps file:function labels", () => {
    const tree = buildFunctionFolders([
      fn("demo", "logDemo"),
      fn("tools/toEmployee", "updateStus"),
      fn("conversations/employee", "getConversations"),
      fn("files/users", "create"),
    ]);

    expect(tree.folders.map((folder) => folder.name)).toEqual([
      "conversations",
      "demo",
      "files",
      "tools",
    ]);
    const demo = tree.folders.find((folder) => folder.name === "demo")!;
    expect(demo.entries.map((entry) => entry.label)).toEqual(["logDemo"]);

    const tools = tree.folders.find((folder) => folder.name === "tools")!;
    expect(tools.entries.map((entry) => entry.label)).toEqual([
      "toEmployee:updateStus",
    ]);
    expect(tools.entries[0]?.path).toBe("tools/toEmployee:updateStus");
  });

  test("handles deep module paths", () => {
    const tree = buildFunctionFolders([fn("a/b/c", "run")]);
    expect(tree.folders[0]?.name).toBe("a");
    expect(tree.folders[0]?.folders[0]?.name).toBe("b");
    expect(tree.folders[0]?.folders[0]?.entries[0]?.label).toBe("c:run");
  });
});
