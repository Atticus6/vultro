import { describe, expect, test } from "bun:test";
import {
  clampColumnWidth,
  COLUMN_MAX_WIDTH,
  COLUMN_MIN_WIDTH,
  defaultColumnWidth,
  displayCellValue,
  isDateLikeField,
  isTimestampValue,
  layoutStorageKey,
  mergeColumnOrder,
  moveColumn,
} from "../src/lib/table-layout";
import type { DocumentValue } from "../src/lib/system-types";
import { formatTimestamp } from "../src/lib/format";

/** Minimal document for the sampling heuristic. */
function doc(values: Record<string, unknown>): DocumentValue {
  return { _id: "id", _creationTime: 1, ...values };
}

describe("isTimestampValue", () => {
  test("accepts millisecond timestamps between 2001 and 2100", () => {
    expect(isTimestampValue(1_700_000_000_000)).toBe(true);
    expect(isTimestampValue(1_000_000_000_001)).toBe(true);
  });

  test("rejects small numbers, strings and non-finite values", () => {
    expect(isTimestampValue(1_000_000_000_000)).toBe(false);
    expect(isTimestampValue(42)).toBe(false);
    expect(isTimestampValue("1700000000000")).toBe(false);
    expect(isTimestampValue(null)).toBe(false);
    expect(isTimestampValue(Number.NaN)).toBe(false);
  });
});

describe("isDateLikeField", () => {
  test("_creationTime is always date-like", () => {
    expect(isDateLikeField("_creationTime", [])).toBe(true);
  });

  test("a numeric timestamp column is date-like", () => {
    expect(
      isDateLikeField("createdAt", [
        doc({ createdAt: 1_700_000_000_000 }),
        doc({ createdAt: 1_700_000_100_000 }),
      ]),
    ).toBe(true);
  });

  test("a single non-timestamp value disqualifies the column", () => {
    expect(
      isDateLikeField("createdAt", [
        doc({ createdAt: 1_700_000_000_000 }),
        doc({ createdAt: 12 }),
      ]),
    ).toBe(false);
    expect(isDateLikeField("age", [doc({ age: 30 })])).toBe(false);
    expect(isDateLikeField("name", [doc({ name: "2026-01-01" })])).toBe(false);
  });

  test("missing values are skipped, an all-empty column is not date-like", () => {
    expect(
      isDateLikeField("createdAt", [doc({}), doc({ createdAt: 1_700_000_000_000 })]),
    ).toBe(true);
    expect(isDateLikeField("createdAt", [doc({})])).toBe(false);
  });

  test("only the first 200 rows are sampled", () => {
    const rows = Array.from({ length: 220 }, (_, index) =>
      doc({ createdAt: index === 210 ? "later" : 1_700_000_000_000 }),
    );
    // The string sits beyond the sampling window, so the column stays date-like.
    expect(isDateLikeField("createdAt", rows)).toBe(true);
  });
});

describe("defaultColumnWidth / clampColumnWidth", () => {
  test("ids and creation times get wider defaults", () => {
    expect(defaultColumnWidth("_id")).toBeGreaterThan(defaultColumnWidth("body"));
    expect(defaultColumnWidth("_creationTime")).toBeGreaterThan(
      defaultColumnWidth("body"),
    );
  });

  test("widths are clamped to the allowed range", () => {
    expect(clampColumnWidth(10)).toBe(COLUMN_MIN_WIDTH);
    expect(clampColumnWidth(5_000)).toBe(COLUMN_MAX_WIDTH);
    expect(clampColumnWidth(200.4)).toBe(200);
    expect(clampColumnWidth(Number.NaN)).toBe(COLUMN_MIN_WIDTH);
  });
});

describe("mergeColumnOrder", () => {
  const defaults = ["_id", "text", "completed", "createdAt", "_creationTime"];

  test("a saved order wins", () => {
    expect(
      mergeColumnOrder(
        ["text", "completed", "createdAt", "_id", "_creationTime"],
        defaults,
      ),
    ).toEqual(["text", "completed", "createdAt", "_id", "_creationTime"]);
  });

  test("removed fields are dropped and new fields inserted at their default spot", () => {
    // The saved order only knows three fields; "completed" and "createdAt" are
    // missing from it, so each lands at its default position relative to what the
    // saved order still contains.
    expect(mergeColumnOrder(["text", "_id", "_creationTime"], defaults)).toEqual([
      "text",
      "_id",
      "completed",
      "createdAt",
      "_creationTime",
    ]);
  });

  test("an empty saved order falls back to the defaults", () => {
    expect(mergeColumnOrder([], defaults)).toEqual(defaults);
  });
});

describe("moveColumn", () => {
  const order = ["_id", "text", "completed", "createdAt"];

  test("moves a column before another one", () => {
    expect(moveColumn(order, "createdAt", "text")).toEqual([
      "_id",
      "createdAt",
      "text",
      "completed",
    ]);
    // Dropping onto a column puts the dragged one in its place; the target keeps
    // its position and shifts right.
    expect(moveColumn(order, "_id", "createdAt")).toEqual([
      "text",
      "completed",
      "_id",
      "createdAt",
    ]);
  });

  test("unknown fields and no-op moves keep the order", () => {
    expect(moveColumn(order, "missing", "text")).toBe(order);
    expect(moveColumn(order, "text", "text")).toBe(order);
  });
});

describe("layoutStorageKey", () => {
  test("scopes the key by component and table", () => {
    expect(layoutStorageKey(null, "todos")).toBe(
      "vultro.dashboard.data.layout.app.todos",
    );
    expect(layoutStorageKey("counter", "counts")).toBe(
      "vultro.dashboard.data.layout.counter.counts",
    );
  });
});

describe("displayCellValue", () => {
  test("renders a timestamp as a date when the toggle is on", () => {
    const ms = 1_700_000_000_000;
    expect(displayCellValue(ms, true, formatTimestamp)).toBe(formatTimestamp(ms));
  });

  test("keeps the raw JSON rendering when the toggle is off", () => {
    expect(displayCellValue(1_700_000_000_000, false, formatTimestamp)).toBe(
      "1700000000000",
    );
    expect(displayCellValue("hi", true, formatTimestamp)).toBe('"hi"');
    expect(displayCellValue(undefined, true, formatTimestamp)).toBe("unset");
    expect(displayCellValue(null, true, formatTimestamp)).toBe("null");
  });

  test("a non-timestamp number is never rendered as a date", () => {
    // A small number cannot be a millisecond timestamp, so the toggle must not
    // turn "42" into "1970/1/1 …".
    expect(displayCellValue(42, true, formatTimestamp)).toBe("42");
  });
});
