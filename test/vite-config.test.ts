/** 验证公开虚拟配置可在客户端和服务端加载，且 URL 覆盖不会改变后端前缀。 */
import { expect, test } from "bun:test";
import { createServer } from "vite";

import { vultro } from "../src/vite/index.ts";

test("虚拟配置共享挂载前缀，并允许单独覆盖客户端地址", async () => {
  for (const override of [undefined, "https://convex.example.com/remote"]) {
    const server = await createServer({
      configFile: false,
      logLevel: "silent",
      server: { middlewareMode: true, ws: false },
      plugins: [
        {
          name: "test-convex-url",
          configResolved(config) {
            config.env.VITE_CONVEX_URL = override;
          },
        },
        vultro({ prefix: "data/" }),
      ],
    });
    try {
      const expectedUrl = override ?? "/data";
      expect(await server.ssrLoadModule("virtual:vultro/config")).toMatchObject(
        {
          prefix: "/data",
          convexUrl: expectedUrl,
        },
      );
      const browserModule = await server.environments.client.transformRequest(
        "virtual:vultro/config",
      );
      expect(browserModule?.code).toContain(`export const prefix = "/data"`);
      expect(browserModule?.code).toContain(
        `export const convexUrl = ${JSON.stringify(expectedUrl)}`,
      );
    } finally {
      await server.close();
    }
  }
});
