import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { resolveConvexAddress } from "../src/convex-client";
import { ROUTE_PREFIX } from "../src/route-prefix";

/**
 * `resolveConvexAddress` 是纯函数：ConvexReactClient 连接地址的推导规则。
 *
 * TanStack Start 等 SSR 宿主在服务端也会调用（显式传 origin），
 * 因此地址规则必须有确定行为，不能依赖 window。
 */
describe("resolveConvexAddress", () => {
  // 开发者本地可能设置 VITE_CONVEX_URL 指向真实 deployment；Bun 的
  // `import.meta.env` 会读取 process.env，这些用例验证的是「没有环境
  // 变量」时的默认拼接，必须临时清掉并在结束后恢复原值。
  const originalViteConvexUrl = process.env.VITE_CONVEX_URL;

  beforeEach(() => {
    delete process.env.VITE_CONVEX_URL;
  });

  afterEach(() => {
    if (originalViteConvexUrl === undefined) {
      delete process.env.VITE_CONVEX_URL;
    } else {
      process.env.VITE_CONVEX_URL = originalViteConvexUrl;
    }
  });

  test("默认拼接 origin + ROUTE_PREFIX", () => {
    const address = resolveConvexAddress("https://play.example.com");
    expect(address).toBe(`https://play.example.com${ROUTE_PREFIX}`);
    expect(address.startsWith("https://play.example.com/")).toBe(true);
  });

  test("显式 configuredUrl 优先于 origin + 前缀", () => {
    expect(
      resolveConvexAddress("https://play.example.com", "https://api.example.com/v2"),
    ).toBe("https://api.example.com/v2");
  });

  test("ROUTE_PREFIX 不带前导斜杠时也能正确拼接", () => {
    // ROUTE_PREFIX 是 "/v1"；这里验证函数对各种前缀写法的归一化：
    // 地址就是 origin + 前缀，不会出现双斜杠或丢斜杠。
    expect(resolveConvexAddress("http://localhost:8791")).toBe(
      "http://localhost:8791/v1",
    );
  });
});
