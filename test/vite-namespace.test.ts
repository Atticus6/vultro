/** 参数化挂载的类型、URL 和 Durable Object 实例名回归测试。 */
import { expect, test } from "bun:test";
import { createServer } from "vite";

import { fillPrefix, matchPrefix, objectName } from "../src/routing.ts";
import { vultro } from "../src/vite/index.ts";

test("路径参数直接充当 namespace，无需额外配置", () => {
  expect(vultro({ prefix: "/convex/:id" }).name).toBe("vultro");
  expect(() => vultro({ prefix: "/convex/:id/:id" })).toThrow(/segment/);
});

test("按完整路径段匹配并隔离实例，不改变静态默认实例名", () => {
  const template = "/convex/:id";
  const first = matchPrefix(template, "/convex/one/api/query");
  const other = matchPrefix(template, "/convex/two/api/query");
  expect(first).toEqual({ prefix: "/convex/one", params: { id: "one" } });
  expect(other).toEqual({ prefix: "/convex/two", params: { id: "two" } });
  expect(matchPrefix(template, "/convex")).toBeUndefined();
  expect(matchPrefix(template, "/convex/%2F/api/query")).toBeUndefined();
  expect(matchPrefix(template, "/convex-other/one/api/query")).toBeUndefined();
  expect(objectName("todos", first!.params)).not.toBe(
    objectName("todos", other!.params),
  );
  expect(objectName("todos", first!.params)).not.toBe(
    objectName("other", first!.params),
  );
  expect(objectName(undefined, first!.params)).not.toBe(
    objectName(undefined, other!.params),
  );
  expect(objectName(undefined, { id: "server" })).not.toBe("server");
  expect(objectName(undefined, {})).toBe("server");
  expect(
    fillPrefix("https://example.com:8443/convex/:id", { id: "one" }, ["id"]),
  ).toBe("https://example.com:8443/convex/one");
  expect(() => fillPrefix(template, { id: "../other" }, ["id"])).toThrow(/id/);
});

test("参数化虚拟配置生成地址，漏传路径参数时抛错", async () => {
  const server = await createServer({
    configFile: false,
    logLevel: "silent",
    server: { middlewareMode: true, ws: false },
    plugins: [vultro({ prefix: "/convex/:id" })],
  });
  try {
    const config = await server.ssrLoadModule("virtual:vultro/config");
    const getConvexUrl: typeof import("virtual:vultro/config").getConvexUrl =
      config.getConvexUrl;
    expect(config.namespace).toBeUndefined();
    expect(getConvexUrl({ id: "one" })).toBe("/convex/one");
    // @ts-expect-error 参数化 URL 不接受空调用。
    expect(() => getConvexUrl()).toThrow(/id/);
    // @ts-expect-error 参数对象不得为空。
    expect(() => getConvexUrl({})).toThrow(/id/);
  } finally {
    await server.close();
  }
});
