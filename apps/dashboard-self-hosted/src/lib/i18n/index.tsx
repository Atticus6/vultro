import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  applyInitialLocale,
  persistLocale,
  resolveInitialLocale,
  translate,
  type Locale,
  type TranslationKey,
  type TranslationParams,
} from "./messages";

/**
 * Dashboard language context.
 *
 * `I18nProvider` sits outside the router (`main.tsx`) so the root login gate, error
 * boundary and every page share one language state. Switching language only updates
 * the context and localStorage; the page is not reloaded.
 */
interface I18nContextValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  toggleLocale: () => void;
  /** Translation function; only keys present in `en.json` are valid. */
  t: (key: TranslationKey, params?: TranslationParams) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({
  children,
  locale: forcedLocale,
}: {
  children: ReactNode;
  /** 宿主控制语言时传入；不传则读 localStorage / 浏览器语言。 */
  locale?: Locale;
}) {
  const [locale, setLocaleState] = useState<Locale>(
    () => forcedLocale ?? resolveInitialLocale(),
  );

  useEffect(() => {
    if (forcedLocale) setLocaleState(forcedLocale);
  }, [forcedLocale]);

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    persistLocale(next);
  }, []);

  const toggleLocale = useCallback(() => {
    setLocale(locale === "en" ? "zh" : "en");
  }, [locale, setLocale]);

  const t = useCallback(
    (key: TranslationKey, params?: TranslationParams) => translate(locale, key, params),
    [locale],
  );

  // Keep `<html lang>` and the document title in sync with the language for browsers / AT.
  useEffect(() => {
    document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
    document.title = translate(locale, "login.title");
  }, [locale]);

  const value = useMemo<I18nContextValue>(
    () => ({ locale, setLocale, toggleLocale, t }),
    [locale, setLocale, toggleLocale, t],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

/** Read the language context; must be used inside `I18nProvider`. */
export function useI18n(): I18nContextValue {
  const value = useContext(I18nContext);
  if (!value) throw new Error("useI18n must be used inside I18nProvider.");
  return value;
}

export { applyInitialLocale, translate, type Locale, type TranslationKey };
