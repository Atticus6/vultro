/**
 * Column layout of the data grid: order, widths and the date / number toggle.
 *
 * The official dashboard keeps all three in `localStorage` per table, and this
 * module mirrors that so a wide table only has to be arranged once. Everything
 * that can be computed without the DOM lives here (pure functions, covered by
 * `test/table-layout.test.ts`); the components only wire the results to inputs.
 */
import type { DocumentValue } from "./system-types";

/**
 * Range of millisecond timestamps the official dashboard treats as dates.
 *
 * Roughly 2001-09 .. 2100: values inside it are shown as dates by default, and a
 * field whose every sampled value is in the range gets the date / number toggle.
 * The bound matches the official bundle so both dashboards agree on a column.
 */
export const TIMESTAMP_MIN = 1e12;
export const TIMESTAMP_MAX = 41e11;

/** Whether one value looks like a millisecond timestamp. */
export function isTimestampValue(value: unknown): boolean {
  return typeof value === "number" && value > TIMESTAMP_MIN && value < TIMESTAMP_MAX;
}

/**
 * Whether a field should be rendered as a date by default.
 *
 * `_creationTime` always is. Any other field qualifies when every value sampled
 * from the current page is a number in the timestamp range; a single string or a
 * small number (an age, a count) means the field is not a date. Only the first
 * 200 rows are sampled: the grid renders at most that many, and scanning a huge
 * page on every render is not worth it.
 */
export function isDateLikeField(field: string, rows: DocumentValue[]): boolean {
  if (field === "_creationTime") return true;
  let seen = 0;
  for (const row of rows.slice(0, 200)) {
    const value = row[field];
    if (value === undefined) continue;
    seen += 1;
    if (!isTimestampValue(value)) return false;
  }
  return seen > 0;
}

/** Default width of a column before the user resizes it. */
export function defaultColumnWidth(field: string): number {
  // Ids and timestamps are the two columns whose values are always long enough to
  // be truncated by a generic width, so they get their own defaults.
  if (field === "_id") return 220;
  if (field === "_creationTime") return 200;
  return 160;
}

/** Narrowest / widest a column can be dragged to. */
export const COLUMN_MIN_WIDTH = 60;
export const COLUMN_MAX_WIDTH = 1000;

/** Clamp a dragged width into the allowed range. */
export function clampColumnWidth(width: number): number {
  if (!Number.isFinite(width)) return COLUMN_MIN_WIDTH;
  return Math.min(COLUMN_MAX_WIDTH, Math.max(COLUMN_MIN_WIDTH, Math.round(width)));
}

/**
 * Apply a saved column order to the current field list.
 *
 * A saved order outlives schema changes, so it can miss fields added later and
 * mention fields that were removed. Unknown entries are dropped, and each missing
 * field is inserted at its default position instead of being appended at the end:
 * a new column shows up where the default layout puts it, next to its neighbours.
 */
export function mergeColumnOrder(saved: string[], defaults: string[]): string[] {
  const present = new Set(defaults);
  const result = saved.filter((field) => present.has(field));
  defaults.forEach((field, index) => {
    if (result.includes(field)) return;
    const nextKnown = defaults
      .slice(index + 1)
      .find((candidate) => result.includes(candidate));
    const at = nextKnown ? result.indexOf(nextKnown) : result.length;
    result.splice(at, 0, field);
  });
  return result;
}

/**
 * Move one field to another field's position (drag and drop reorder).
 *
 * The dragged column is removed first and then inserted where the target now sits,
 * which is what dropping onto a column means visually: the target shifts one place
 * to the right instead of being jumped over.
 */
export function moveColumn(order: string[], field: string, before: string): string[] {
  if (field === before) return order;
  if (!order.includes(field) || !order.includes(before)) return order;
  const next = order.filter((candidate) => candidate !== field);
  next.splice(next.indexOf(before), 0, field);
  return next;
}

/** Persisted layout of one table. */
export interface TableLayout {
  /** Field order, empty until the user drags a column. */
  order: string[];
  /** Explicit widths in pixels, keyed by field. */
  widths: Record<string, number>;
  /** Fields the user switched to date / number rendering. */
  dates: Record<string, boolean>;
}

/** Layout with nothing customised, used as the fallback everywhere. */
export const EMPTY_LAYOUT: TableLayout = { order: [], widths: {}, dates: {} };

/** localStorage key of one table's layout (per component, like the official UI). */
export function layoutStorageKey(componentId: string | null, table: string): string {
  return `vultro.dashboard.data.layout.${componentId || "app"}.${table}`;
}

/** Read a saved layout; a corrupt or missing entry yields {@link EMPTY_LAYOUT}. */
export function readLayout(key: string): TableLayout {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return EMPTY_LAYOUT;
    const parsed = JSON.parse(raw) as Partial<TableLayout>;
    return {
      order: Array.isArray(parsed.order)
        ? parsed.order.filter((field): field is string => typeof field === "string")
        : [],
      widths:
        parsed.widths && typeof parsed.widths === "object"
          ? Object.fromEntries(
              Object.entries(parsed.widths).filter(
                (entry): entry is [string, number] => typeof entry[1] === "number",
              ),
            )
          : {},
      dates:
        parsed.dates && typeof parsed.dates === "object"
          ? Object.fromEntries(
              Object.entries(parsed.dates).filter(
                (entry): entry is [string, boolean] => typeof entry[1] === "boolean",
              ),
            )
          : {},
    };
  } catch {
    // localStorage can be disabled (private mode) and the stored JSON can be from
    // an older version; either way the default layout is a safe fallback.
    return EMPTY_LAYOUT;
  }
}

/** Persist a layout; failures are ignored because the layout is only a convenience. */
export function writeLayout(key: string, layout: TableLayout): void {
  try {
    localStorage.setItem(key, JSON.stringify(layout));
  } catch {
    // Same as above: an unwritable localStorage must not break the page.
  }
}

/**
 * Text shown for one cell, honouring the date / number toggle.
 *
 * Kept next to the layout helpers because the toggle only changes presentation:
 * the stored value stays a number, and the cell editor still edits that number.
 */
export function displayCellValue(
  value: unknown,
  asDate: boolean,
  formatTimestamp: (ms: number) => string,
): string {
  if (asDate && typeof value === "number" && isTimestampValue(value)) {
    return formatTimestamp(value);
  }
  if (value === undefined) return "unset";
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
