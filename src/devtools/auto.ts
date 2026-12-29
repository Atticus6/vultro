/**
 * 兼容旧版注入地址。当前 Vite 插件直接注入 `client.ts`；旧入口依然从自己的
 * URL 查询参数读取位置和默认语言，只有带 `position` 时才挂载。
 */
import { initDevTools, type DevToolsPosition } from "./client.ts";

const POSITIONS: DevToolsPosition[] = [
  "bottom-right",
  "bottom-left",
  "top-right",
  "top-left",
];

const query = new URL(import.meta.url).searchParams;
const requested = query.get("position");
const locale = query.get("locale");
if (
  typeof window !== "undefined" &&
  typeof document !== "undefined" &&
  requested
) {
  initDevTools({
    position: POSITIONS.includes(requested as DevToolsPosition)
      ? (requested as DevToolsPosition)
      : "bottom-right",
    locale: locale === "en" || locale === "zh" ? locale : undefined,
  });
}
