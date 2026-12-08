import { describe, expect, test } from "bun:test";
import {
  decodeU64,
  encodeU64,
  initialVersion,
  versionWithTimestamp,
} from "../src/sync-protocol.ts";

describe("sync protocol version", () => {
  test("u64 Base64 round-trip (little-endian encoding matching the Convex client)", () => {
    for (const value of [0, 1, 255, 256, 1_700_000_000_000, 9_007_199_254_740_991]) {
      const encoded = encodeU64(value);
      expect(encoded.length).toBe(12); // 8 bytes -> 12 Base64 characters
      expect(decodeU64(encoded)).toBe(value);
    }
  });

  test("the initial version is 0/0/0", () => {
    const version = initialVersion();
    expect(version.querySet).toBe(0);
    expect(version.identity).toBe(0);
    expect(decodeU64(version.ts)).toBe(0);
  });

  test("an advanced timestamp never moves backwards", () => {
    const version = initialVersion();
    const first = versionWithTimestamp(version, 1000);
    expect(decodeU64(first.ts)).toBe(1000);
    const second = versionWithTimestamp(first, 500);
    expect(decodeU64(second.ts)).toBe(1000);
    expect(second.querySet).toBe(first.querySet);
    expect(second.identity).toBe(first.identity);
  });
});
