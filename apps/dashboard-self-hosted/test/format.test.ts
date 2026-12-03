import { describe, expect, test } from "bun:test";
import {
  errorMessage,
  formatBytes,
  formatDuration,
  formatRelativeTime,
  formatTimestamp,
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
    expect(formatDuration(0)).toBe("0ms");
    expect(formatDuration(0.25)).toBe("250ms");
    expect(formatDuration(1.234)).toBe("1.23s");
    expect(formatDuration(undefined)).toBe("—");
  });

  test("formatTimestamp 使用官方的本地时间格式", () => {
    // 构造本地时间，避免测试机时区影响断言。
    const timestamp = new Date(2026, 11, 3, 5, 10, 7).getTime();
    expect(formatTimestamp(timestamp)).toBe("2026/12/3 05:10:07");
    expect(formatTimestamp(undefined)).toBe("—");
  });

  test("formatRelativeTime 输出英文相对时间", () => {
    const now = new Date(2026, 11, 3, 12, 0, 0).getTime();
    const original = Date.now;
    Date.now = () => now;
    try {
      expect(formatRelativeTime(now - 500)).toBe("just now");
      expect(formatRelativeTime(now - 30_000)).toBe("30 seconds ago");
      expect(formatRelativeTime(now - 60_000)).toBe("1 minute ago");
      expect(formatRelativeTime(now - 3 * 60_000)).toBe("3 minutes ago");
      expect(formatRelativeTime(now + 2 * 3_600_000)).toBe("in 2 hours");
      expect(formatRelativeTime(now - 90_000)).toBe("1 minute ago");
    } finally {
      Date.now = original;
    }
  });

  test("stringifyJson 支持 BigInt", () => {
    expect(stringifyJson({ nextTs: 1_700_000_000_000_000_000n })).toContain(
      '"1700000000000000000"',
    );
  });

  test("parseJsonObject 只接受对象", () => {
    expect(parseJsonObject("")).toEqual({});
    expect(parseJsonObject('{"text":"hi"}')).toEqual({ text: "hi" });
    expect(() => parseJsonObject("[1,2]")).toThrow(/Expected a JSON object/);
    expect(() => parseJsonObject("{oops")).toThrow(/Failed to parse JSON/);
  });

  test("parseJsonDocuments 支持单对象与数组", () => {
    expect(parseJsonDocuments('{"text":"a"}')).toEqual([{ text: "a" }]);
    expect(parseJsonDocuments('[{"text":"a"},{"text":"b"}]')).toEqual([
      { text: "a" },
      { text: "b" },
    ]);
    expect(() => parseJsonDocuments("[]")).toThrow(/cannot be empty/);
    expect(() => parseJsonDocuments("[1]")).toThrow(/not a JSON object/);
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
