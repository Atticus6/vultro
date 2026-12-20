/**
 * API 前缀：所有路由挂到 `/convex` 下，storage URL 也带上前缀。
 */

import { describe, expect, test } from "bun:test";

import { createHttpHandler } from "../src/http.ts";
import { createTestEngine } from "./helpers.ts";

function request(
  path: string,
  body?: unknown,
  options: { local?: boolean } = {},
): { request: Request; options: { local?: boolean } } {
  return {
    request: new Request(`http://localhost${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? {} : { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    options,
  };
}

describe("http prefix", () => {
  test("函数调用 / 系统接口 / health 都在前缀下", async () => {
    const { engine, close } = await createTestEngine({ prefix: "/convex" });
    try {
      const handler = createHttpHandler(engine);

      const query = request("/convex/api/query", {
        path: "messages:list",
        args: [{ room: "general" }],
      });
      const queryResponse = await handler(query.request, query.options);
      expect(queryResponse.status).toBe(200);
      expect(((await queryResponse.json()) as { status: string }).status).toBe(
        "success",
      );

      const root = request("/api/query", {
        path: "messages:list",
        args: [{ room: "general" }],
      });
      expect((await handler(root.request, root.options)).status).toBe(404);

      expect((await handler(request("/health").request)).status).toBe(200);
      const prefixedHealth = await handler(request("/convex/health").request);
      expect(prefixedHealth.status).toBe(200);
      expect(((await prefixedHealth.json()) as { status: string }).status).toBe(
        "ok",
      );

      const schemas = request("/convex/api/json_schemas", undefined, {
        local: true,
      });
      const schemasResponse = await handler(schemas.request, schemas.options);
      expect(schemasResponse.status).toBe(200);
    } finally {
      close();
    }
  });

  test("storage URL 带前缀", async () => {
    const { engine, close } = await createTestEngine({ prefix: "convex" });
    try {
      const id = await engine.storage.store(new TextEncoder().encode("x"), {
        contentType: "text/plain",
      });
      expect(await engine.storage.getUrl(id)).toBe(
        `/convex/_storage/file/${id}`,
      );
    } finally {
      close();
    }
  });
});
