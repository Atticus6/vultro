/**
 * HTTP 路由：dashboard / 设置 / run_test_function / 404 隔离。
 */

import { describe, expect, test } from "bun:test";

import { createHttpHandler } from "../src/http.ts";
import { createTestEngine } from "./helpers.ts";

function request(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Request {
  return new Request(`http://localhost${path}`, {
    method: options.method ?? (options.body === undefined ? "GET" : "POST"),
    headers: {
      ...(options.body === undefined
        ? {}
        : { "content-type": "application/json" }),
      ...options.headers,
    },
    ...(options.body === undefined
      ? {}
      : { body: JSON.stringify(options.body) }),
  });
}

describe("http routes", () => {
  test("HEAD 复用 GET 的路由与响应头，尾部通配符不吞掉相似前缀", async () => {
    const { engine, close } = await createTestEngine({ prefix: "/convex" });
    try {
      const handler = createHttpHandler(engine);
      // 普通路径字符可编码，并且路由匹配不读取查询参数。
      const head = await handler(
        request("/convex/%68ealth?check=1", {
          method: "HEAD",
        }),
      );
      expect(head.status).toBe(200);
      expect(head.headers.get("content-type")).toContain("application/json");
      expect(head.headers.get("access-control-allow-origin")).toBe("*");
      expect(await head.text()).toBe("");

      const wrongMethod = await handler(
        request("/convex/health", { method: "POST" }),
      );
      expect(wrongMethod.status).toBe(404);
      for (const path of ["/convex", "/convex/"]) {
        const response = await handler(request(path));
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ status: "error" });
      }
      const unrelated = await handler(request("/convex-other"));
      expect(unrelated.status).toBe(404);
      expect(await unrelated.text()).toBe("404 Not Found");
    } finally {
      close();
    }
  });
  test("jwks / query_ts 公开，query_at_ts 等价于普通 query", async () => {
    const { engine, close } = await createTestEngine();
    try {
      const handler = createHttpHandler(engine);

      const jwks = await handler(request("/.well-known/jwks.json"));
      expect(jwks.status).toBe(200);
      expect(await jwks.json()).toEqual({ keys: [] });

      const ts = await handler(request("/api/query_ts"));
      expect(ts.status).toBe(200);
      expect(typeof ((await ts.json()) as { ts: string }).ts).toBe("string");

      await engine.runMutation("messages:send", {
        room: "r",
        author: "a",
        body: "hi",
      });
      const historical = await handler(
        request("/api/query_at_ts", {
          body: { path: "messages:list", args: [{ room: "r" }] },
        }),
      );
      expect(historical.status).toBe(200);
      expect(((await historical.json()) as { status: string }).status).toBe(
        "success",
      );
    } finally {
      close();
    }
  });

  test("run_test_function：本机可执行，远程拒绝", async () => {
    const { engine, close } = await createTestEngine();
    try {
      const handler = createHttpHandler(engine);
      const body = {
        adminKey: "local",
        path: "messages:send",
        args: { room: "r", author: "a", body: "run" },
      };

      const remote = await handler(request("/api/run_test_function", { body }));
      expect(remote.status).toBe(403);

      const local = await handler(request("/api/run_test_function", { body }), {
        local: true,
      });
      expect(local.status).toBe(200);
      expect(((await local.json()) as { status: string }).status).toBe(
        "success",
      );
      expect(await engine.runQuery("messages:count", {})).toBe(1);
    } finally {
      close();
    }
  });

  test("设置接口：本机 / Bearer 访问，远程 403", async () => {
    const { engine, close } = await createTestEngine({ adminToken: "secret" });
    try {
      const handler = createHttpHandler(engine);

      const remote = await handler(request("/list_usage_limits"));
      expect(remote.status).toBe(403);

      // 配置 adminToken 后本机也需要凭据（与 isSystemRequest 一致）。
      const local = await handler(request("/list_usage_limits"), {
        local: true,
      });
      expect(local.status).toBe(403);

      const bearer = await handler(
        request("/list_usage_limits", {
          headers: { authorization: "Bearer secret" },
        }),
      );
      expect(bearer.status).toBe(200);
      expect(await bearer.json()).toEqual({ usageLimits: [] });

      // /api/v1 前缀同样命中。
      const prefixed = await handler(
        request("/api/v1/get_current_usage", {
          headers: { authorization: "Convex secret" },
        }),
      );
      expect(prefixed.status).toBe(200);
    } finally {
      close();
    }
  });

  test("旧 dashboard / HTTP actions 返回 JSON 404", async () => {
    const { engine, close } = await createTestEngine();
    try {
      const handler = createHttpHandler(engine);
      for (const path of ["/_dashboard", "/_dashboard/api/session", "/_http"]) {
        const response = await handler(request(path));
        expect(response.status).toBe(404);
        expect(((await response.json()) as { status: string }).status).toBe(
          "error",
        );
      }
    } finally {
      close();
    }
  });

  test("app_metrics 需要 dashboard 权限", async () => {
    const { engine, close } = await createTestEngine();
    try {
      const handler = createHttpHandler(engine);
      const remote = await handler(
        request("/api/app_metrics/latency_percentiles"),
      );
      expect(remote.status).toBe(403);

      const local = await handler(
        request(
          "/api/app_metrics/latency_percentiles?window=%7B%22num_buckets%22%3A2%7D",
        ),
        { local: true },
      );
      expect(local.status).toBe(200);
      const body = (await local.json()) as Array<[number, unknown[]]>;
      expect(body[0]?.[1]).toHaveLength(2);
    } finally {
      close();
    }
  });
});
