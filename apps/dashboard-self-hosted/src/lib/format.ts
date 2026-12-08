/**
 * Formatting helpers for display only.
 *
 * These functions do not depend on React or global state, so they are tested
 * directly in `bun:test` (see `test/format.test.ts`). Tables and the logs page
 * reuse them heavily, and stable output matters more than perfect localisation:
 * a timestamp looks the same on every page, so debugging is not confused by format drift.
 *
 * Localised strings (relative time, JSON validation errors) are passed explicitly
 * through the optional `locale` argument, defaulting to English so pure tests stay environment-independent.
 */
import { translate, type Locale, type TranslationKey } from "./i18n/messages";

/** Format a byte count as a human readable size (base 1024). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const exponent = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1,
  );
  const value = bytes / 1024 ** exponent;
  // One decimal below 10, otherwise round, to avoid noise like 1023.9 KB in tables.
  const digits = value < 10 && exponent > 0 ? 1 : 0;
  return `${value.toFixed(digits)} ${units[exponent]}`;
}

/**
 * Format a millisecond timestamp.
 *
 * `_creationTime` and log timestamps are in milliseconds, but `nextTs` in the system
 * UDFs is in **nanoseconds** (Convex's scheduling protocol); callers must divide by
 * 1e6 themselves. This function only handles milliseconds so units never mix.
 */
export function formatTimestamp(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  // The official dashboard uses a fixed local format like `2026/12/3 05:10:07`:
  // month / day unpadded, time padded. Do not rely on the system locale, or a zh
  // system would render a different date format and diverge from official screenshots.
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** Relative time such as `3 minutes ago`; matches the official schedules / history lists. */
export function formatRelativeTime(
  ms: number | null | undefined,
  locale: Locale = "en",
): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  const diff = Date.now() - ms;
  const abs = Math.abs(diff);
  const future = diff < 0;
  const units = [
    [1000, "second"],
    [60_000, "minute"],
    [3_600_000, "hour"],
    [86_400_000, "day"],
  ] as const;
  for (let i = units.length - 1; i >= 0; i--) {
    const [size, unit] = units[i]!;
    if (abs >= size) {
      const count = Math.floor(abs / size);
      return translate(locale, relativeTimeKey(unit, count, future), { count });
    }
  }
  return translate(locale, "time.justNow");
}

/**
 * Pick the translation key for a relative time.
 *
 * A switch rather than string concatenation keeps the returned key a valid
 * `TranslationKey` at compile time: a typo fails the type check.
 */
function relativeTimeKey(
  unit: (typeof RELATIVE_UNITS)[number],
  count: number,
  future: boolean,
): TranslationKey {
  const one = count === 1;
  if (unit === "second") {
    return future
      ? one
        ? "time.inSecond.one"
        : "time.inSecond.other"
      : one
        ? "time.secondAgo.one"
        : "time.secondAgo.other";
  }
  if (unit === "minute") {
    return future
      ? one
        ? "time.inMinute.one"
        : "time.inMinute.other"
      : one
        ? "time.minuteAgo.one"
        : "time.minuteAgo.other";
  }
  if (unit === "hour") {
    return future
      ? one
        ? "time.inHour.one"
        : "time.inHour.other"
      : one
        ? "time.hourAgo.one"
        : "time.hourAgo.other";
  }
  return future
    ? one
      ? "time.inDay.one"
      : "time.inDay.other"
    : one
      ? "time.dayAgo.one"
      : "time.dayAgo.other";
}

const RELATIVE_UNITS = ["second", "minute", "hour", "day"] as const;

/** Format `executionTime` (seconds) as milliseconds / seconds. */
export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) {
    return "—";
  }
  if (seconds < 1) return `${Math.round(seconds * 1000)}ms`;
  return `${seconds.toFixed(2)}s`;
}

/**
 * JSON serialisation that also copes with BigInt in the Convex transport.
 *
 * Scheduled times in system UDFs use `BigInt` nanoseconds. Browser `JSON.stringify`
 * throws on BigInt, so everything goes through this replacer; BigInt is rendered
 * as a decimal string to avoid losing precision past `Number.MAX_SAFE_INTEGER`.
 */
export function stringifyJson(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, item) => (typeof item === "bigint" ? item.toString() : item),
    2,
  );
}

/**
 * Parse a JSON object entered by the user.
 *
 * Only plain objects are accepted: arrays / scalars passed to `addDocument` or a
 * function call fail later with a more obscure server error, so the editor rejects
 * them up front. Empty input is treated as `{}` so a new document can be edited partially.
 */
export function parseJsonObject(
  text: string,
  locale: Locale = "en",
): Record<string, unknown> {
  const trimmed = text.trim();
  if (!trimmed) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new Error(
      translate(locale, "parseJson.failed", {
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(translate(locale, "parseJson.expectedObject"));
  }
  return parsed as Record<string, unknown>;
}

/** Document IDs are long, so tables show the first and last 6 characters. */
export function shortId(id: string): string {
  if (id.length <= 16) return id;
  return `${id.slice(0, 6)}…${id.slice(-6)}`;
}

/** Turn any error into a displayable string. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "data" in error) {
    const data = (error as { data?: { message?: string } }).data;
    if (data?.message) return data.message;
  }
  return String(error);
}

/**
 * Parse input for adding documents.
 *
 * The dashboard's Add panel accepts two shapes:
 * - a single JSON object: `{ "text": "hi" }`
 * - a JSON array: `[{ "text": "a" }, { "text": "b" }]`
 *
 * Every array item must be an object; an empty array is invalid so a stray click
 * on "Create" cannot silently do nothing.
 */
export function parseJsonDocuments(
  text: string,
  locale: Locale = "en",
): Record<string, unknown>[] {
  const trimmed = text.trim();
  if (!trimmed) throw new Error(translate(locale, "parseJson.enterAtLeastOne"));
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new Error(
      translate(locale, "parseJson.failed", {
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  const documents = Array.isArray(parsed) ? parsed : [parsed];
  if (documents.length === 0) {
    throw new Error(translate(locale, "parseJson.emptyArray"));
  }
  for (const [index, document] of documents.entries()) {
    if (!document || typeof document !== "object" || Array.isArray(document)) {
      throw new Error(translate(locale, "parseJson.itemNotObject", { index: index + 1 }));
    }
  }
  return documents as Record<string, unknown>[];
}

/** Official Logs row time format: `Dec 03, 00:26:57.945`; zh uses localised dates. */
export function formatLogTimestamp(ms: number, locale: Locale = "en"): string {
  const date = new Date(ms);
  const text = date.toLocaleString(locale === "zh" ? "zh-CN" : "en-US", {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  return `${text}.${String(ms % 1000).padStart(3, "0")}`;
}
