import { describe, expect, test } from "bun:test";
import {
  errorMessage,
  formatBytes,
  formatDuration,
  parseJsonDocuments,
  parseJsonObject,
  shortId,
  stringifyJson,
} from "../src/lib/format";

describe("format helpers", () => {
  test("formatBytes 使用 1024 进制并处理边界", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(-1)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1024)).toBe("1.0 KB");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(10 * 1024 * 1024)).toBe("10 MB");
  });

  test("formatDuration 在秒与毫秒之间切换", () => {
    expect(formatDuration(0)).toBe("0 ms");
    expect(formatDuration(0.25)).toBe("250 ms");
    expect(formatDuration(1.234)).toBe("1.23 s");
    expect(formatDuration(undefined)).toBe("—");
  });

  test("stringifyJson 支持 BigInt", () => {
    expect(stringifyJson({ nextTs: 1_700_000_000_000_000_000n })).toContain(
      '"1700000000000000000"',
    );
  });

  test("parseJsonObject 只接受对象", () => {
    expect(parseJsonObject("")).toEqual({});
    expect(parseJsonObject('{"text":"hi"}')).toEqual({ text: "hi" });
    expect(() => parseJsonObject("[1,2]")).toThrow(/需要一个 JSON 对象/);
    expect(() => parseJsonObject("{oops")).toThrow(/JSON 解析失败/);
  });

  test("parseJsonDocuments 支持单对象与数组", () => {
    expect(parseJsonDocuments('{"text":"a"}')).toEqual([{ text: "a" }]);
    expect(parseJsonDocuments('[{"text":"a"},{"text":"b"}]')).toEqual([
      { text: "a" },
      { text: "b" },
    ]);
    expect(() => parseJsonDocuments("[]")).toThrow(/不能为空/);
    expect(() => parseJsonDocuments("[1]")).toThrow(/不是 JSON 对象/);
  });

  test("shortId 只截断长 ID", () => {
    expect(shortId("abc")).toBe("abc");
    expect(shortId("1234567890abcdefghij")).toBe("123456…efghij");
  });

  test("errorMessage 兼容 Convex 错误结构", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage({ data: { message: "from data" } })).toBe("from data");
    expect(errorMessage("plain")).toBe("plain");
  });
});
