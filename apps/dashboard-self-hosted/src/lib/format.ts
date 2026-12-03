/**
 * 纯展示用的格式化工具。
 *
 * 这些函数不依赖 React，也不读全局状态，因此可以直接在 `bun:test` 里
 * 测试（见 `test/format.test.ts`）。Dashboard 的表格 / 日志页会大量复用
 * 它们，保持输出稳定比「本地化到极致」更重要：同一个时间戳在所有页面
 * 都显示成同一种格式，排查问题时不会被格式差异干扰。
 *
 * 需要本地化的文案（相对时间、JSON 校验错误）通过可选的 `locale`
 * 参数显式传入，默认英文，保证纯函数测试不受运行环境影响。
 */
import { translate, type Locale, type TranslationKey } from "./i18n/messages";

/** 把字节数格式化成人类可读的大小（1024 进制）。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const exponent = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1,
  );
  const value = bytes / 1024 ** exponent;
  // 小于 10 时保留一位小数，否则取整，避免表格里出现 1023.9 KB 这种噪声。
  const digits = value < 10 && exponent > 0 ? 1 : 0;
  return `${value.toFixed(digits)} ${units[exponent]}`;
}

/**
 * 格式化毫秒时间戳。
 *
 * `_creationTime` 和日志时间都是毫秒，但系统 UDF 里的 `nextTs` 是
 * **纳秒**（Convex 的调度协议），调用方需要自己先除 1e6。这里只负责
 * 毫秒，避免不同单位混在一起。
 */
export function formatTimestamp(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  // 官方 dashboard 固定使用 `2026/12/3 05:10:07` 这种本地时间格式：
  // 月 / 日不补零，时分秒补零。不要依赖系统 locale，否则中文系统会
  // 渲染成 `2026年12月3日`，与官方截图不一致。
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** 相对时间，例如 `3 minutes ago`；与官方调度 / 历史列表一致。 */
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
 * 选择相对时间对应的词条。
 *
 * 用 switch 而不是拼接字符串，保证返回的 key 在编译期就是合法的
 * `TranslationKey`，拼错名字会直接类型报错。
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

/** 把 `executionTime`（秒）格式化成毫秒 / 秒。 */
export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) {
    return "—";
  }
  if (seconds < 1) return `${Math.round(seconds * 1000)}ms`;
  return `${seconds.toFixed(2)}s`;
}

/**
 * JSON 序列化，兼容 Convex 传输层里的 BigInt。
 *
 * 系统 UDF 的调度时间使用 `BigInt` 表示纳秒。浏览器端 `JSON.stringify`
 * 遇到 BigInt 会直接抛错，所以统一走这个 replacer；展示时把 BigInt
 * 转成十进制字符串，避免超过 `Number.MAX_SAFE_INTEGER` 后丢精度。
 */
export function stringifyJson(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, item) => (typeof item === "bigint" ? item.toString() : item),
    2,
  );
}

/**
 * 解析用户输入的 JSON 对象。
 *
 * 只接受普通对象：数组 / 标量传给 `addDocument`、函数调用都会在服务端
 * 报出更晦涩的错误，不如在编辑器里直接提示。空输入按 `{}` 处理，方便
 * 新建文档时只改其中几个字段。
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

/** 文档 ID 太长，表格里只显示前后各 6 个字符。 */
export function shortId(id: string): string {
  if (id.length <= 16) return id;
  return `${id.slice(0, 6)}…${id.slice(-6)}`;
}

/** 把任意错误转成可展示的字符串。 */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "data" in error) {
    const data = (error as { data?: { message?: string } }).data;
    if (data?.message) return data.message;
  }
  return String(error);
}

/**
 * 解析新增文档输入。
 *
 * Dashboard 的 Add 面板允许两种写法：
 * - 单个 JSON 对象：`{ "text": "hi" }`
 * - JSON 数组：`[{ "text": "a" }, { "text": "b" }]`
 *
 * 数组里的每一项都必须是对象；空数组视为无效，避免用户误点“创建”后
 * 什么也没发生。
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

/** 官方 Logs 行时间格式：`Dec 03, 00:26:57.945`；中文界面使用本地化日期。 */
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
