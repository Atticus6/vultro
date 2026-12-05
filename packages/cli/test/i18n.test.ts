import { describe, expect, test } from "bun:test";
import { resolveLocale } from "../src/i18n.ts";

describe("CLI i18n", () => {
  test("解析语言标签并回退未知语言", () => {
    expect(resolveLocale("en")).toBe("en");
    expect(resolveLocale("en-US")).toBe("en");
    expect(resolveLocale("zh")).toBe("zh");
    expect(resolveLocale("zh-CN")).toBe("zh");
    expect(resolveLocale("zh-Hans")).toBe("zh");
    expect(resolveLocale("fr")).toBeUndefined();
    expect(resolveLocale(undefined)).toBeUndefined();
  });
});
