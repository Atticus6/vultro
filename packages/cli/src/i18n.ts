/**
 * CLI 的轻量国际化（i18n）。
 *
 * 为什么要自己做而不是引入 i18next：
 * - CLI 只有英文 / 中文两种语言，字符串数量可控；
 * - 不增加启动依赖，`vultro` 的冷启动保持轻量；
 * - `localize(en, zh)` 把两种文案放在调用点旁边，代码评审时能直接看到
 *   两种语言的对应关系，避免 key 和翻译分离后逐渐漂移。
 *
 * 语言选择顺序：
 * 1. 命令行 `--lang en|zh`；
 * 2. 环境变量 `VULTRO_LANG`；
 * 3. 默认英文。
 *
 * 注意：这里不读取系统 `LANG` / `LC_ALL`，因为需求明确要求默认英文；
 * 自动跟随系统会让 CI / agent 环境出现不确定的输出语言。
 */

/** CLI 支持的语言。 */
export type Locale = "en" | "zh";

/** 默认语言：英文。 */
export const DEFAULT_LOCALE: Locale = "en";

/**
 * 解析语言值。
 *
 * 接受 `en` / `en-US` / `zh` / `zh-CN` / `zh-Hans` 等常见写法；
 * 无法识别时返回 undefined，由调用方决定回退。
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

/** 设置当前进程的 CLI 语言。 */
export function setLocale(locale: Locale): void {
  currentLocale = locale;
}

/** 读取当前语言。 */
export function getLocale(): Locale {
  return currentLocale;
}

/**
 * 按当前语言返回文案。
 *
 * 约定第一个参数是英文、第二个参数是中文；参数化文案请直接使用模板字符串：
 *
 * ```ts
 * localize(`Found ${count} modules`, `找到 ${count} 个模块`);
 * ```
 */
export function localize(english: string, chinese: string): string {
  return currentLocale === "zh" ? chinese : english;
}

/** 当前是否为中文，便于少数需要改变结构而不只是文案的分支。 */
export function isChinese(): boolean {
  return currentLocale === "zh";
}
