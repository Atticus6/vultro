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
  test("中英文词条 key 完全一致", () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort());
  });

  test("所有词条都有非空翻译", () => {
    for (const locale of LOCALES) {
      for (const key of Object.keys(en)) {
        expect(messages[locale][key as keyof typeof en].trim().length).toBeGreaterThan(0);
      }
    }
  });

  test("translate 替换占位符", () => {
    expect(translate("en", "pagination.page", { page: 2 })).toBe("Page 2");
    expect(translate("zh", "pagination.page", { page: 2 })).toBe("第 2 页");
    expect(translate("en", "files.total", { count: "1,024" })).toBe("Total Files 1,024");
  });

  test("缺少参数时保留占位符，方便发现漏传", () => {
    expect(translate("en", "pagination.page")).toBe("Page {page}");
  });

  test("formatRelativeTime 跟随语言", () => {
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

  test("JSON 校验错误跟随语言", () => {
    expect(() => parseJsonObject("{oops", "zh")).toThrow(/JSON 解析失败/);
    expect(() => parseJsonDocuments("[1]", "zh")).toThrow(/第 1 项/);
  });
});
