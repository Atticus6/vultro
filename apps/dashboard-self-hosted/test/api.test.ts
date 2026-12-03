import { afterEach, describe, expect, test } from "bun:test";
import { checkDeploymentInfo, joinUrlPath, normalizeDeploymentUrl } from "../src/lib/api";

/** 每个测试结束都把 fetch 还原，避免污染其它测试文件。 */
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** 用最小的 Response 替身构造 fetch 返回值，只关心 status / body。 */
function jsonResponse(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("deployment URL 处理", () => {
  test("补全协议、去掉尾斜杠并保留前缀", () => {
    expect(normalizeDeploymentUrl("localhost:8787/v1")).toBe("http://localhost:8787/v1");
    expect(normalizeDeploymentUrl("https://play.example.com/v1/")).toBe(
      "https://play.example.com/v1",
    );
  });

  test("拒绝非法协议与空值", () => {
    expect(normalizeDeploymentUrl("")).toBeNull();
    expect(normalizeDeploymentUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeDeploymentUrl("ftp://example.com")).toBeNull();
  });

  test("joinUrlPath 只保留一个斜杠", () => {
    expect(joinUrlPath("http://localhost:8787/v1", "/api/usage")).toBe(
      "http://localhost:8787/v1/api/usage",
    );
    expect(joinUrlPath("http://localhost:8787/v1/", "api/usage")).toBe(
      "http://localhost:8787/v1/api/usage",
    );
  });
});

describe("checkDeploymentInfo 登录探测", () => {
  test("两个接口都通过时返回权限", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return jsonResponse(200, {});
    }) as typeof fetch;

    const result = await checkDeploymentInfo("http://localhost:8787/v1", "pass");
    expect(result.ok).toBe(true);
    // 带 /v1 前缀时两个探测地址都必须保留前缀，不能被规范化吃掉。
    expect(urls).toEqual([
      "http://localhost:8787/v1/api/check_admin_key",
      "http://localhost:8787/v1/api/usage",
    ]);
  });

  test("/api/usage 返回 403 时明确报 unauthorized", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      return String(input).endsWith("/api/usage")
        ? jsonResponse(403, { message: "Permission denied" })
        : jsonResponse(200, {});
    }) as typeof fetch;

    const result = await checkDeploymentInfo("http://localhost:8787/v1", "pass");
    expect(result).toEqual({ ok: false, reason: "unauthorized" });
  });

  test("旧后端没有 check_admin_key 时按完整权限放行", async () => {
    globalThis.fetch = (async (_input: RequestInfo | URL) =>
      jsonResponse(404)) as typeof fetch;
    const result = await checkDeploymentInfo("http://localhost:8787/v1", "pass");
    expect(result.ok).toBe(true);
  });

  test("空 key 与非法地址直接判为 invalid-url", async () => {
    expect(await checkDeploymentInfo("http://localhost:8787/v1", "  ")).toEqual({
      ok: false,
      reason: "invalid-url",
    });
    expect(await checkDeploymentInfo("javascript:alert(1)", "pass")).toEqual({
      ok: false,
      reason: "invalid-url",
    });
  });

  test("网络异常重试后报 unreachable，不会误报成 key 错误", async () => {
    // Promise<never> 与 Promise<Response> 没有结构重叠，先转 unknown 再断言。
    globalThis.fetch = (async (_input: RequestInfo | URL) => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const result = await checkDeploymentInfo("http://localhost:8787/v1", "pass");
    expect(result).toEqual({ ok: false, reason: "unreachable" });
  });
});
