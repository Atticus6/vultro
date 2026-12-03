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
 * Dashboard 语言上下文。
 *
 * `I18nProvider` 放在路由器外层（`main.tsx`），这样根路由的登录门禁、
 * 错误边界和所有页面都能拿到同一份语言状态。切换语言只更新 context
 * 并写入 localStorage，不刷新页面。
 */
interface I18nContextValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  toggleLocale: () => void;
  /** 翻译函数；key 只在 `en.json` 中存在的字符串才合法。 */
  t: (key: TranslationKey, params?: TranslationParams) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(resolveInitialLocale);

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

  // 语言变化时同步 `<html lang>` 与页面标题，便于浏览器 / 辅助技术识别。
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

/** 读取语言上下文；必须在 `I18nProvider` 内使用。 */
export function useI18n(): I18nContextValue {
  const value = useContext(I18nContext);
  if (!value) throw new Error("useI18n must be used inside I18nProvider.");
  return value;
}

export { applyInitialLocale, translate, type Locale, type TranslationKey };
