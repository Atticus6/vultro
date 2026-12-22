/** Nitro 模块 preset 判定的回归测试。 */
import { describe, expect, test } from "bun:test";
import { isCloudflareWorkerPreset, vultroNitro } from "../src/index.ts";

describe("vultroNitro preset", () => {
  test("区分 Cloudflare Worker、Pages 与静态预设", () => {
    expect(isCloudflareWorkerPreset("cloudflare-module")).toBe(true);
    expect(isCloudflareWorkerPreset("cloudflare_durable")).toBe(true);
    expect(isCloudflareWorkerPreset("cloudflare-pages")).toBe(false);
    expect(isCloudflareWorkerPreset("cloudflare_pages")).toBe(false);
    expect(isCloudflareWorkerPreset("cloudflare-pages-static")).toBe(false);
    expect(isCloudflareWorkerPreset("node-server")).toBe(false);
  });

  test("cloudflare-pages 明确报错而不是生成无效 DO 配置", () => {
    expect(() =>
      vultroNitro({ prefix: "/convex" }).setup({
        options: { preset: "cloudflare-pages", dev: false },
      } as never),
    ).toThrow(/cloudflare-pages/);
  });

  test("默认客户端地址包含 baseURL，handler route 不重复 baseURL", () => {
    const previousMarker = process.env.VULTRO_NITRO_VITE;
    const previousUrl = process.env.VITE_CONVEX_URL;
    const previousDefault = process.env.VULTRO_CONVEX_URL_DEFAULT;
    delete process.env.VULTRO_NITRO_VITE;
    delete process.env.VITE_CONVEX_URL;
    delete process.env.VULTRO_CONVEX_URL_DEFAULT;
    const handlers: Array<{ route: string }> = [];
    const options = {
      preset: "node-server",
      baseURL: "/app/",
      dev: false,
      rootDir: process.cwd(),
      features: {},
      virtual: {},
      alias: {},
      plugins: [],
      handlers,
    };
    try {
      vultroNitro({ prefix: "/convex" }).setup({
        options,
        logger: { info() {}, warn() {}, error() {} },
        hooks: { hook() {} },
      } as never);
      expect(String(process.env.VITE_CONVEX_URL)).toBe("/app/convex");
      expect(
        handlers.some((h) => h.route === "/convex/api/:version/sync"),
      ).toBe(true);
      expect(handlers.some((h) => h.route.startsWith("/app/"))).toBe(false);
    } finally {
      if (previousMarker === undefined) delete process.env.VULTRO_NITRO_VITE;
      else process.env.VULTRO_NITRO_VITE = previousMarker;
      if (previousUrl === undefined) delete process.env.VITE_CONVEX_URL;
      else process.env.VITE_CONVEX_URL = previousUrl;
      if (previousDefault === undefined)
        delete process.env.VULTRO_CONVEX_URL_DEFAULT;
      else process.env.VULTRO_CONVEX_URL_DEFAULT = previousDefault;
    }
  });
});
