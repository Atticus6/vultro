import { describe, expect, test } from "bun:test";
import {
  formatRelativeTime,
  parseJsonDocuments,
  parseJsonObject,
} from "../src/lib/format";
import en from "../src/lib/i18n/en.json";
import zh from "../src/lib/i18n/zh.json";
import { LOCALES, messages, translate } from "../src/lib/i18n/messages";

describe("i18n", () => {
  test("English and Chinese keys match exactly", () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort());
  });

  test("every message has a non-empty translation", () => {
    for (const locale of LOCALES) {
      for (const key of Object.keys(en)) {
        expect(messages[locale][key as keyof typeof en].trim().length).toBeGreaterThan(0);
      }
    }
  });

  test("translate substitutes placeholders", () => {
    expect(translate("en", "pagination.page", { page: 2 })).toBe("Page 2");
    expect(translate("zh", "pagination.page", { page: 2 })).toBe("第 2 页");
    expect(translate("en", "files.total", { count: "1,024" })).toBe("Total Files 1,024");
  });

  test("keeps placeholders when a param is missing so omissions are visible", () => {
    expect(translate("en", "pagination.page")).toBe("Page {page}");
  });

  test("formatRelativeTime follows the language", () => {
    const now = new Date(2026, 11, 3, 12, 0, 0).getTime();
    const original = Date.now;
    Date.now = () => now;
    try {
      expect(formatRelativeTime(now - 30_000, "en")).toBe("30 seconds ago");
      expect(formatRelativeTime(now - 30_000, "zh")).toBe("30 秒前");
      expect(formatRelativeTime(now - 60_000, "zh")).toBe("1 分钟前");
      expect(formatRelativeTime(now + 2 * 3_600_000, "zh")).toBe("2 小时后");
    } finally {
      Date.now = original;
    }
  });

  test("JSON validation errors follow the language", () => {
    expect(() => parseJsonObject("{oops", "zh")).toThrow(/JSON 解析失败/);
    expect(() => parseJsonDocuments("[1]", "zh")).toThrow(/第 1 项/);
  });
});
