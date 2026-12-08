import { describe, expect, test } from "bun:test";
import { createRuntimeWorker } from "@vultro/runtime-cf";

/**
 * Tests for the Worker route prefix (`prefix`).
 *
 * The core convention is "strip only at the handler layer": the Worker receives
 * `/v/api/query` and must forward `/api/query` to the DO. That way the kernel never knows
 * a prefix exists, and the Convex client protocol, `/_storage/*` and the system UDFs need
 * no changes.
 */

/** Records the request path the DO receives, to assert the prefix really was stripped. */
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

describe("Worker route prefix", () => {
  test("the DO receives the original path after the prefix is stripped", async () => {
    const { seen, namespace } = createCapturingNamespace();
    const worker = createRuntimeWorker(1, [], {}, "/v");

    const response = await worker.fetch(
      new Request("https://example.com/v/api/query", { method: "POST" }),
      env(namespace),
    );

    expect(response.status).toBe(200);
    // Key assertion: the DO sees `/api/query`, without the prefix.
    expect(seen).toEqual(["/api/query"]);
  });

  test("prefix spellings are tolerated: v / /v / /v/ are equivalent", async () => {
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

  test("the prefix itself (no trailing slash) is reachable", async () => {
    const { seen, namespace } = createCapturingNamespace();
    const worker = createRuntimeWorker(1, [], {}, "/v");
    await worker.fetch(new Request("https://example.com/v/health"), env(namespace));
    expect(seen).toEqual(["/health"]);
  });

  test("the JWKS public key path is forwarded to the DO (Convex Auth verification)", async () => {
    const { seen, namespace } = createCapturingNamespace();
    const worker = createRuntimeWorker(1, [], {}, "/v");
    const response = await worker.fetch(
      new Request("https://example.com/v/.well-known/jwks.json"),
      env(namespace),
    );
    expect(response.status).toBe(200);
    expect(seen).toEqual(["/.well-known/jwks.json"]);
  });

  test("requests outside the prefix return 404 and never leak to the DO", async () => {
    const { seen, namespace } = createCapturingNamespace();
    const worker = createRuntimeWorker(1, [], {}, "/v");
    const response = await worker.fetch(
      new Request("https://example.com/api/query", { method: "POST" }),
      env(namespace),
    );
    expect(response.status).toBe(404);
    // A request without the prefix must not be forwarded.
    expect(seen).toEqual([]);
  });

  test("the prefix only matches whole path segments, so /version is not treated as /v", async () => {
    const { seen, namespace } = createCapturingNamespace();
    const worker = createRuntimeWorker(1, [], {}, "/v");
    const response = await worker.fetch(
      new Request("https://example.com/version/health"),
      env(namespace),
    );
    expect(response.status).toBe(404);
    expect(seen).toEqual([]);
  });

  test("an empty prefix means no prefix", async () => {
    const { seen, namespace } = createCapturingNamespace();
    const worker = createRuntimeWorker(1, [], {}, "");
    await worker.fetch(
      new Request("https://example.com/api/query", { method: "POST" }),
      env(namespace),
    );
    expect(seen).toEqual(["/api/query"]);
  });

  test("with a prefix, /_storage/* and the sync path are stripped correctly too", async () => {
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
