import { describe, expect, test } from "bun:test";
import { createRuntimeWorker } from "@vultro/runtime-cf";

/**
 * Worker 路由前缀（`prefix`）测试。
 *
 * 前缀的核心约定是「只在 handler 层剥离」：进入 Worker 时是 `/v/api/query`，
 * 转发给 DO 时必须是 `/api/query`。这样内核完全不知道前缀存在，Convex
 * 客户端协议、`/_storage/*`、系统 UDF 都不需要改。
 */

/** 记录 DO 收到的请求路径，用于断言前缀确实被剥掉了。 */
function createCapturingNamespace() {
  const seen: string[] = [];
  return {
    seen,
    namespace: {
      idFromName: (name: string) => name,
      get: () => ({
        async fetch(request: Request) {
          seen.push(new URL(request.url).pathname);
          return new Response("from-do", { status: 200 });
        },
      }),
    },
  };
}

function env(namespace: unknown) {
  return { VULTRO_DO: namespace, VULTRO_SYNC_DO: namespace } as never;
}

describe("Worker 路由前缀", () => {
  test("剥掉前缀后转发给 DO 的是原始路径", async () => {
    const { seen, namespace } = createCapturingNamespace();
    const worker = createRuntimeWorker(1, [], {}, "/v");

    const response = await worker.fetch(
      new Request("https://example.com/v/api/query", { method: "POST" }),
      env(namespace),
    );

    expect(response.status).toBe(200);
    // 关键断言：DO 看到的是 `/api/query`，不带前缀。
    expect(seen).toEqual(["/api/query"]);
  });

  test("前缀写法容错：v / /v / /v/ 等价", async () => {
    for (const prefix of ["v", "/v", "/v/", "  /v/  "]) {
      const { seen, namespace } = createCapturingNamespace();
      const worker = createRuntimeWorker(1, [], {}, prefix);
      await worker.fetch(
        new Request("https://example.com/v/api/query", { method: "POST" }),
        env(namespace),
      );
      expect(seen).toEqual(["/api/query"]);
    }
  });

  test("前缀本身（无尾斜杠）也能访问", async () => {
    const { seen, namespace } = createCapturingNamespace();
    const worker = createRuntimeWorker(1, [], {}, "/v");
    await worker.fetch(new Request("https://example.com/v/health"), env(namespace));
    expect(seen).toEqual(["/health"]);
  });

  test("JWKS 公钥路径转发给 DO（Convex Auth 验签）", async () => {
    const { seen, namespace } = createCapturingNamespace();
    const worker = createRuntimeWorker(1, [], {}, "/v");
    const response = await worker.fetch(
      new Request("https://example.com/v/.well-known/jwks.json"),
      env(namespace),
    );
    expect(response.status).toBe(200);
    expect(seen).toEqual(["/.well-known/jwks.json"]);
  });

  test("不在前缀下的请求返回 404，不会漏到 DO", async () => {
    const { seen, namespace } = createCapturingNamespace();
    const worker = createRuntimeWorker(1, [], {}, "/v");
    const response = await worker.fetch(
      new Request("https://example.com/api/query", { method: "POST" }),
      env(namespace),
    );
    expect(response.status).toBe(404);
    // 没有前缀的请求不该被转发。
    expect(seen).toEqual([]);
  });

  test("前缀只匹配完整路径段，/version 不会被当成 /v", async () => {
    const { seen, namespace } = createCapturingNamespace();
    const worker = createRuntimeWorker(1, [], {}, "/v");
    const response = await worker.fetch(
      new Request("https://example.com/version/health"),
      env(namespace),
    );
    expect(response.status).toBe(404);
    expect(seen).toEqual([]);
  });

  test("空前缀等于不启用前缀", async () => {
    const { seen, namespace } = createCapturingNamespace();
    const worker = createRuntimeWorker(1, [], {}, "");
    await worker.fetch(
      new Request("https://example.com/api/query", { method: "POST" }),
      env(namespace),
    );
    expect(seen).toEqual(["/api/query"]);
  });

  test("带前缀时 /_storage/* 与同步路径同样被正确剥离", async () => {
    const { seen, namespace } = createCapturingNamespace();
    const worker = createRuntimeWorker(1, [], {}, "/v");

    await worker.fetch(
      new Request("https://example.com/v/_storage/file/abc"),
      env(namespace),
    );
    await worker.fetch(new Request("https://example.com/v/api/1/sync"), env(namespace));

    expect(seen).toEqual(["/_storage/file/abc", "/api/1/sync"]);
  });
});
