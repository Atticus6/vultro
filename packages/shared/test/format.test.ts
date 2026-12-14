/**
 * @vultro/shared 纯函数测试。
 */

import { describe, expect, test } from "bun:test";

import {
  formatBytes,
  formatDurationMs,
  formatDurationSeconds,
} from "../src/index.ts";

describe("formatBytes", () => {
  test("handles zero, negative and non-finite values", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(-1)).toBe("0 B");
    expect(formatBytes(Number.NaN)).toBe("0 B");
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe("0 B");
  });

  test("uses base 1024 and auto precision", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1024)).toBe("1.0 KB");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(10 * 1024 * 1024)).toBe("10 MB");
    expect(formatBytes(1.9 * 1024 * 1024)).toBe("1.9 MB");
    expect(formatBytes(1024 ** 3)).toBe("1.0 GB");
  });

  test("supports precise, compact and maxUnit styles", () => {
    expect(formatBytes(1536, { precision: 2 })).toBe("1.50 KB");
    expect(formatBytes(1536, { compact: true, precision: 1 })).toBe("1.5KB");
    expect(formatBytes(2 * 1024 ** 3, { maxUnit: "MB", precision: 1 })).toBe(
      "2048.0 MB",
    );
    // B 始终取整；precision 不能把非法值传给 toFixed。
    expect(formatBytes(1536.5, { maxUnit: "B", precision: 2 })).toBe("1537 B");
    expect(formatBytes(1536, { precision: Number.POSITIVE_INFINITY })).toBe(
      "2 KB",
    );
    expect(() => formatBytes(1536, { precision: 101 })).not.toThrow();
  });
});

describe("formatDuration", () => {
  test("formats milliseconds and seconds", () => {
    expect(formatDurationMs(0)).toBe("<1ms");
    expect(formatDurationMs(0.42)).toBe("0.42ms");
    expect(formatDurationMs(4.7)).toBe("4.7ms");
    expect(formatDurationMs(174)).toBe("174ms");
    expect(formatDurationMs(1234)).toBe("1.23s");
    expect(formatDurationMs(undefined)).toBe("—");

    expect(formatDurationSeconds(0)).toBe("<1ms");
    expect(formatDurationSeconds(0.0004)).toBe("0.40ms");
    expect(formatDurationSeconds(0.25)).toBe("250ms");
    expect(formatDurationSeconds(1.234)).toBe("1.23s");
    expect(formatDurationSeconds(null)).toBe("—");
  });
});
