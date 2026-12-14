/**
 * @vultro/shared
 *
 * 只放不依赖 React / DOM / Cloudflare binding 的纯函数。当前主要为：
 * - 字节数格式化（Dashboard / DevTools / 用量页共用）；
 * - 耗时格式化（Dashboard / embedded Dashboard / CLI 共用）。
 *
 * 有 UI 状态、i18n 文案或平台 API 依赖的逻辑不要放进来，避免把应用层
 * 依赖带进 Worker / CLI 包。
 */

export {
  formatBytes,
  type ByteUnit,
  type FormatBytesOptions,
} from "./format-bytes.ts";
export { formatDurationMs, formatDurationSeconds } from "./format-duration.ts";
