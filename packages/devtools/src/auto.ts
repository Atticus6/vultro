/**
 * Legacy zero-config entry point.
 *
 * `client.ts` mounts itself when its URL carries `?position=`, which is what the Vite
 * plugin injects now (one module, so the plugin's cache buster covers the whole
 * overlay). This module is kept for links that still point at it and simply mounts the
 * overlay from its own query, if any.
 */
import { initDevTools, type DevToolsPosition } from "./client.ts";

const POSITIONS: DevToolsPosition[] = [
  "bottom-right",
  "bottom-left",
  "top-right",
  "top-left",
];

const requested = new URL(import.meta.url).searchParams.get("position");
if (typeof window !== "undefined" && typeof document !== "undefined" && requested) {
  initDevTools({
    position: POSITIONS.includes(requested as DevToolsPosition)
      ? (requested as DevToolsPosition)
      : "bottom-right",
  });
}
