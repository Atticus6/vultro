import { describe, expect, test } from "bun:test";
import { resolveLocale } from "../src/i18n.ts";

describe("CLI i18n", () => {
  test("resolves locale tags and falls back for unknown ones", () => {
    expect(resolveLocale("en")).toBe("en");
    expect(resolveLocale("en-US")).toBe("en");
    expect(resolveLocale("zh")).toBe("zh");
    expect(resolveLocale("zh-CN")).toBe("zh");
    expect(resolveLocale("zh-Hans")).toBe("zh");
    expect(resolveLocale("fr")).toBeUndefined();
    expect(resolveLocale(undefined)).toBeUndefined();
  });
});
