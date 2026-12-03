import { describe, expect, test } from "bun:test";
import { joinUrlPath, normalizeDeploymentUrl } from "../src/lib/api";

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
