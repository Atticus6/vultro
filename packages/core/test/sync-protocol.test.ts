import { describe, expect, test } from "bun:test";
import {
  decodeU64,
  encodeU64,
  initialVersion,
  versionWithTimestamp,
} from "../src/sync-protocol.ts";

describe("同步协议版本", () => {
  test("u64 Base64 往返（与 Convex 客户端一致的小端编码）", () => {
    for (const value of [0, 1, 255, 256, 1_700_000_000_000, 9_007_199_254_740_991]) {
      const encoded = encodeU64(value);
      expect(encoded.length).toBe(12); // 8 字节 -> 12 个 Base64 字符
      expect(decodeU64(encoded)).toBe(value);
    }
  });

  test("初始版本为 0/0/0", () => {
    const version = initialVersion();
    expect(version.querySet).toBe(0);
    expect(version.identity).toBe(0);
    expect(decodeU64(version.ts)).toBe(0);
  });

  test("推进时间戳时不会回退", () => {
    const version = initialVersion();
    const first = versionWithTimestamp(version, 1000);
    expect(decodeU64(first.ts)).toBe(1000);
    const second = versionWithTimestamp(first, 500);
    expect(decodeU64(second.ts)).toBe(1000);
    expect(second.querySet).toBe(first.querySet);
    expect(second.identity).toBe(first.identity);
  });
});
