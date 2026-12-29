/** 验证 Dashboard 的预检在开发模式可通过 Vite 到达后端。 */
import { expect, test } from "bun:test";
import { createServer } from "vite";

import { vultro } from "../src/vite/index.ts";

test("Vite 将 Dashboard 的预检交给开发后端", async () => {
  for (const mode of ["development", "production"]) {
    const server = await createServer({
      configFile: false,
      logLevel: "silent",
      mode,
      plugins: [
        vultro(),
        {
          name: "test-worker",
          configureServer(server) {
            // 模拟 Cloudflare 插件注册的 Worker，区分 Vite 自己的预检响应。
            server.middlewares.use((_request, response) => {
              response.writeHead(204, { "x-test-backend": "reached" }).end();
            });
          },
        },
      ],
      server: { host: "127.0.0.1", port: 0, ws: false },
    });
    try {
      await server.listen();
      const base = server.resolvedUrls?.local[0];
      if (!base) throw new Error("Vite 未提供本地监听地址");
      const response = await fetch(new URL("/convex/api/usage", base), {
        method: "OPTIONS",
        headers: {
          origin: "https://dashboard-embedded.vultro.app",
          "access-control-request-method": "GET",
          "access-control-request-headers": "content-type",
        },
      });
      expect(response.headers.get("x-test-backend")).toBe(
        mode === "development" ? "reached" : null,
      );
    } finally {
      await server.close();
    }
  }
});
