import { describe, expect, test } from "bun:test";
import { timestampToMillis } from "../src/lib/metrics";

describe("metrics helpers", () => {
  test("converts secs/nanos timestamps to milliseconds", () => {
    expect(
      timestampToMillis({ secs_since_epoch: 1_700_000_000, nanos_since_epoch: 0 }),
    ).toBe(1_700_000_000_000);
    expect(
      timestampToMillis({
        secs_since_epoch: 1_700_000_000,
        nanos_since_epoch: 500_000_000,
      }),
    ).toBe(1_700_000_000_500);
  });
});
