import { afterEach, describe, expect, test } from "bun:test";
import { checkDeploymentInfo, joinUrlPath, normalizeDeploymentUrl } from "../src/lib/api";

/** Restore fetch after every test to avoid leaking into other test files. */
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** Build fetch responses with a minimal Response stand-in; only status / body matter. */
function jsonResponse(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("deployment URL handling", () => {
  test("adds the protocol, strips the trailing slash and keeps the prefix", () => {
    expect(normalizeDeploymentUrl("localhost:8787/v1")).toBe("http://localhost:8787/v1");
    expect(normalizeDeploymentUrl("https://play.example.com/v1/")).toBe(
      "https://play.example.com/v1",
    );
  });

  test("schemeless hosts inherit the dashboard protocol", () => {
    const original = (globalThis as { window?: unknown }).window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { location: { protocol: "https:" } },
    });
    try {
      // 线上 Dashboard 是 https，若这里默认 http，浏览器会把请求当作 mixed
      // content 拦截，登录页只会显示“无法连接 / 检查 CORS”。
      expect(normalizeDeploymentUrl("demo-d.vultro.app")).toBe(
        "https://demo-d.vultro.app",
      );
      expect(normalizeDeploymentUrl("localhost:8787/v1")).toBe(
        "http://localhost:8787/v1",
      );
      expect(normalizeDeploymentUrl("127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
    } finally {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: original,
      });
    }
  });

  test("rejects invalid protocols and empty values", () => {
    expect(normalizeDeploymentUrl("")).toBeNull();
    expect(normalizeDeploymentUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeDeploymentUrl("ftp://example.com")).toBeNull();
  });

  test("joinUrlPath keeps a single slash", () => {
    expect(joinUrlPath("http://localhost:8787/v1", "/api/usage")).toBe(
      "http://localhost:8787/v1/api/usage",
    );
    expect(joinUrlPath("http://localhost:8787/v1/", "api/usage")).toBe(
      "http://localhost:8787/v1/api/usage",
    );
  });
});

describe("checkDeploymentInfo login probe", () => {
  test("returns permissions when both endpoints pass", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return jsonResponse(200, {});
    }) as typeof fetch;

    const result = await checkDeploymentInfo("http://localhost:8787/v1", "pass");
    expect(result.ok).toBe(true);
    // With a /v1 prefix both probe URLs must keep it; normalisation must not eat it.
    expect(urls).toEqual([
      "http://localhost:8787/v1/api/check_admin_key",
      "http://localhost:8787/v1/api/usage",
    ]);
  });

  test("reports unauthorized explicitly when /api/usage returns 403", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      return String(input).endsWith("/api/usage")
        ? jsonResponse(403, { message: "Permission denied" })
        : jsonResponse(200, {});
    }) as typeof fetch;

    const result = await checkDeploymentInfo("http://localhost:8787/v1", "pass");
    expect(result).toEqual({ ok: false, reason: "unauthorized" });
  });

  test("allows full access when an old backend lacks check_admin_key", async () => {
    globalThis.fetch = (async (_input: RequestInfo | URL) =>
      jsonResponse(404)) as typeof fetch;
    const result = await checkDeploymentInfo("http://localhost:8787/v1", "pass");
    expect(result.ok).toBe(true);
  });

  test("远程地址仍需密钥，也会拒绝无效地址", async () => {
    expect(await checkDeploymentInfo("https://example.com", "  ")).toEqual({
      ok: false,
      reason: "invalid-url",
    });
    expect(await checkDeploymentInfo("javascript:alert(1)", "pass")).toEqual({
      ok: false,
      reason: "invalid-url",
    });
  });

  test("本地免密连接须通过管理接口探测，即使旧版没有 check_admin_key", async () => {
    let usageStatus = 200;
    globalThis.fetch = (async (input: RequestInfo | URL, options?: RequestInit) => {
      expect(new Headers(options?.headers).has("Authorization")).toBe(false);
      return jsonResponse(String(input).endsWith("/api/usage") ? usageStatus : 404);
    }) as typeof fetch;

    const url = "http://127.0.0.1:8787/v1";
    expect((await checkDeploymentInfo(url, "")).ok).toBe(true);
    usageStatus = 403;
    expect(await checkDeploymentInfo(url, "")).toEqual({
      ok: false,
      reason: "unauthorized",
    });
    usageStatus = 404;
    expect(await checkDeploymentInfo(url, "")).toEqual({
      ok: false,
      reason: "unreachable",
    });
  });

  test("reports unreachable after retries instead of a bogus key error", async () => {
    // Promise<never> and Promise<Response> have no structural overlap, so go through unknown first.
    globalThis.fetch = (async (_input: RequestInfo | URL) => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const result = await checkDeploymentInfo("http://localhost:8787/v1", "pass");
    expect(result).toEqual({ ok: false, reason: "unreachable" });
  });
});
