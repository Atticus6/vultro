import en from "./en.json";
import zh from "./zh.json";

/**
 * Dashboard i18n messages and locale resolution.
 *
 * Design notes:
 * - `en.json` is the single source of truth: `TranslationKey` is derived from its
 *   keys, so a typo in `t()` fails at type-check time;
 * - `zh.json` is constrained to `Record<TranslationKey, string>`, so a missing or
 *   misspelled key also fails to compile;
 * - placeholders use `{name}` and are substituted once by `translate()`.
 *
 * The file deliberately avoids React so pure helpers (time formatting, error parsing)
 * can share the same translations and be tested directly under `bun:test`.
 */

/** Supported locales. Adding one means adding a JSON file and a `messages` entry. */
export const LOCALES = ["en", "zh"] as const;

export type Locale = (typeof LOCALES)[number];

/** Every valid translation key, derived automatically from the English messages. */
export type TranslationKey = keyof typeof en;

/** Interpolation params; values are stringified and substituted for `{name}`. */
export type TranslationParams = Record<string, string | number>;

/**
 * Chinese messages must cover every English key.
 *
 * It is explicitly typed `Record<TranslationKey, string>` instead of using
 * `typeof zh`, so a missing or misspelled key in `zh.json` fails type checking.
 */
const zhMessages: Record<TranslationKey, string> = zh;

/** Message tables per locale; missing English keys are already caught by the type system. */
export const messages: Record<Locale, Record<TranslationKey, string>> = {
  en,
  zh: zhMessages,
};

/** Locale preference storage key; like theme and credentials it lives only in the browser. */
const STORAGE_KEY = "vultro.dashboard.locale";

/** Whether an arbitrary string is a supported locale. */
export function isLocale(value: string | null | undefined): value is Locale {
  return value === "en" || value === "zh";
}

/**
 * Resolve the initial locale.
 *
 * Priority: explicit user choice in localStorage > browser language > English.
 * A browser language starting with `zh` selects Chinese; everything else falls back
 * to English so unknown languages still get a complete UI.
 */
export function resolveInitialLocale(): Locale {
  if (typeof window === "undefined") return "en";
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (isLocale(stored)) return stored;
  } catch {
    // localStorage is unreadable in private mode; fall back to the browser language.
  }
  const language = window.navigator.language?.toLowerCase() ?? "";
  return language.startsWith("zh") ? "zh" : "en";
}

/** Persist the locale choice; a failed write still applies to the current session. */
export function persistLocale(locale: Locale): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, locale);
  } catch {
    // Ignore write failures in private mode.
  }
}

/**
 * Translate a single key.
 *
 * Placeholders like `{count}` in `template` are replaced from `params.count`; a
 * missing param is left as-is so dropped params are visible during development. If
 * the target locale lacks the key (should not happen) it falls back to English, then the key.
 */
export function translate(
  locale: Locale,
  key: TranslationKey,
  params?: TranslationParams,
): string {
  const template = messages[locale][key] ?? messages.en[key] ?? key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}

/**
 * Sync `<html lang>` before React mounts so screen readers and browser translation
 * do not use the wrong language for the first frame.
 */
export function applyInitialLocale(): Locale {
  const locale = resolveInitialLocale();
  if (typeof document !== "undefined") {
    document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
  }
  return locale;
}
