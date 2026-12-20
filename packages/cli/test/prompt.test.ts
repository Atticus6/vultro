import { describe, expect, test } from "bun:test";

import {
  isInteractiveTerminal,
  parseConfirmInput,
  parseSelectInput,
} from "../src/prompt.ts";

describe("interactive prompt helpers", () => {
  test("选择输入支持空值、序号和选项名", () => {
    const choices = [
      { value: "alpha", description: "backend" },
      { value: "beta", description: "react" },
    ] as const;
    expect(parseSelectInput("", choices, "alpha")).toBe("alpha");
    expect(parseSelectInput("2", choices, "alpha")).toBe("beta");
    expect(parseSelectInput(" beta ", choices, "alpha")).toBe("beta");
    expect(parseSelectInput("3", choices, "alpha")).toBeUndefined();
    expect(parseSelectInput("unknown", choices, "alpha")).toBeUndefined();
  });

  test("确认输入支持 y / n / 默认值并拒绝无效输入", () => {
    expect(parseConfirmInput("", true)).toBe(true);
    expect(parseConfirmInput("", false)).toBe(false);
    expect(parseConfirmInput("Y", false)).toBe(true);
    expect(parseConfirmInput("no", true)).toBe(false);
    expect(parseConfirmInput("maybe", true)).toBeUndefined();
  });

  test("只有 stdin 与 stdout 都是 TTY 才启用交互", () => {
    expect(isInteractiveTerminal({ isTTY: true }, { isTTY: true })).toBe(true);
    expect(isInteractiveTerminal({ isTTY: true }, { isTTY: false })).toBe(false);
    expect(isInteractiveTerminal({ isTTY: false }, { isTTY: true })).toBe(false);
  });
});
