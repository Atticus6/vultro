import en from "./en.json";
import zh from "./zh.json";

/**
 * Dashboard 国际化词条与语言解析。
 *
 * 设计要点：
 * - 英文词条 `en.json` 是「唯一事实来源」：`TranslationKey` 直接由它的
 *   key 推导，调用 `t()` 时写错 key 会在类型检查阶段报错；
 * - 中文词条 `zh.json` 被约束成 `Record<TranslationKey, string>`，
 *   漏翻或拼错 key 同样会编译失败；
 * - 占位符统一使用 `{name}`，由 `translate()` 做一次字符串替换。
 *
 * 这个文件刻意不依赖 React，纯函数（格式化时间、解析错误等）也能复用
 * 同一套翻译，并可以在 `bun:test` 里直接测试。
 */

/** 支持的语言。新增语言时同时补 JSON 与 `messages` 映射即可。 */
export const LOCALES = ["en", "zh"] as const;

export type Locale = (typeof LOCALES)[number];

/** 所有合法翻译 key，由英文词条自动推导。 */
export type TranslationKey = keyof typeof en;

/** 插值参数；值会被转成字符串后替换 `{name}`。 */
export type TranslationParams = Record<string, string | number>;

/**
 * 中文词条必须覆盖全部英文 key。
 *
 * 这里显式标注为 `Record<TranslationKey, string>`，而不是直接使用
 * `typeof zh`：只要 `zh.json` 少一个 key 或写错名字，类型检查就会报错。
 */
const zhMessages: Record<TranslationKey, string> = zh;

/** 各语言的词条表。英文缺失 key 时类型系统已经兜底。 */
export const messages: Record<Locale, Record<TranslationKey, string>> = {
  en,
  zh: zhMessages,
};

/** 语言偏好存储 key；与主题、凭据一样只存在浏览器本地。 */
const STORAGE_KEY = "vultro.dashboard.locale";

/** 判断任意字符串是否是受支持的语言。 */
export function isLocale(value: string | null | undefined): value is Locale {
  return value === "en" || value === "zh";
}

/**
 * 解析初始语言。
 *
 * 优先级：localStorage 中用户显式选择 > 浏览器语言 > 英文。
 * 浏览器语言以 `zh` 开头时使用中文，其余一律回退英文，保证未知语言
 * 也有完整界面。
 */
export function resolveInitialLocale(): Locale {
  if (typeof window === "undefined") return "en";
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (isLocale(stored)) return stored;
  } catch {
    // 隐私模式下 localStorage 不可读，继续按浏览器语言判断。
  }
  const language = window.navigator.language?.toLowerCase() ?? "";
  return language.startsWith("zh") ? "zh" : "en";
}

/** 持久化语言选择；写入失败时当前会话仍然生效。 */
export function persistLocale(locale: Locale): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, locale);
  } catch {
    // 忽略隐私模式下的写入失败。
  }
}

/**
 * 翻译单个 key。
 *
 * `template` 中形如 `{count}` 的占位符会用 `params.count` 替换；未提供
 * 对应参数时保留原样，方便开发阶段发现漏传参数。目标语言缺少该 key
 * （理论上不会发生）时回退英文，再回退 key 本身。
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
 * 在 React 挂载前同步 `<html lang>`，避免屏幕阅读器与浏览器翻译功能
 * 在首帧使用错误语言。
 */
export function applyInitialLocale(): Locale {
  const locale = resolveInitialLocale();
  if (typeof document !== "undefined") {
    document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
  }
  return locale;
}
