/**
 * Lightweight internationalization (i18n) for the CLI.
 *
 * Why roll our own instead of adding i18next:
 * - The CLI only speaks English / Chinese and the string count is small;
 * - No extra startup dependency, keeping `vultro` cold starts light;
 * - `localize(en, zh)` keeps both texts next to the call site, so reviewers can
 *   see the correspondence directly and keys cannot drift away from their
 *   translations.
 *
 * Locale resolution order:
 * 1. `--lang en|zh` on the command line;
 * 2. the `VULTRO_LANG` environment variable;
 * 3. English by default.
 *
 * Note: the system `LANG` / `LC_ALL` are ignored because the requirement is an
 * English default; following the system would make the output language
 * unpredictable in CI / agent environments.
 */

/** Locales supported by the CLI. */
export type Locale = "en" | "zh";

/** Default locale: English. */
export const DEFAULT_LOCALE: Locale = "en";

/**
 * Resolves a locale value.
 *
 * Accepts common forms such as `en` / `en-US` / `zh` / `zh-CN` / `zh-Hans`;
 * returns undefined for unrecognized input so the caller decides the fallback.
 */
export function resolveLocale(value: string | undefined): Locale | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized.startsWith("zh")) return "zh";
  if (normalized.startsWith("en")) return "en";
  return undefined;
}

const initialLocale = resolveLocale(process.env.VULTRO_LANG) ?? DEFAULT_LOCALE;

let currentLocale: Locale = initialLocale;

/** Sets the CLI locale for the current process. */
export function setLocale(locale: Locale): void {
  currentLocale = locale;
}

/** Returns the current locale. */
export function getLocale(): Locale {
  return currentLocale;
}

/**
 * Returns text for the current locale.
 *
 * By convention the first argument is English and the second is Chinese;
 * interpolated texts use template literals directly:
 *
 * ```ts
 * localize(`Found ${count} modules`, `找到 ${count} 个模块`);
 * ```
 */
export function localize(english: string, chinese: string): string {
  return currentLocale === "zh" ? chinese : english;
}

/** Whether Chinese is active, for the few branches that change structure instead of just wording. */
export function isChinese(): boolean {
  return currentLocale === "zh";
}
