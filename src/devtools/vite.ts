import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";
import type { DevToolsLocale } from "./i18n.ts";

/**
 * `vultroDevTools()`: the in-app DevTools overlay, development only.
 *
 * The overlay lives in `client.ts`: it patches `window.WebSocket` before the app
 * boots, decodes the sync protocol and renders the traffic in a shadow root. It
 * mounts itself only when the module URL carries `?position=`, so importing
 * `vultro/devtools/client` by hand never double-mounts.
 *
 * Delivery is pure frontend: `transformIndexHtml` prepends one
 * `<script type="module" src="/@fs/<path>/client.ts?position=…&v=…">` tag, and Vite's
 * own dev server compiles that TypeScript module like application code (same
 * transform, same cache, same reload). The `v=` query is the file's mtime, so a page
 * never keeps running an older overlay after the file changes. There is no bespoke
 * HTTP endpoint and no hand-rolled transpiler in this plugin; the only thing it adds
 * is the entry tag and the `server.fs.allow` entry the `/@fs` URL needs.
 *
 * Nothing is injected outside `vite` + `development`, so a build contains zero
 * DevTools bytes. `vultro()` merges these hooks by default (see
 * `createDevToolsHooks`), so one entry in the `plugins` array is enough;
 * `vultroDevTools()` remains for projects that want the overlay on its own.
 */

/** Where the overlay docks on screen. */
export type DevToolsPosition =
  "bottom-right" | "bottom-left" | "top-right" | "top-left";

/** Options for {@link vultroDevTools}. */
export interface VultroDevToolsOptions {
  /**
   * Turn the overlay off without removing the plugin.
   *
   * Only consulted in development: a build never includes the overlay.
   */
  enabled?: boolean;
  /** Dock corner; defaults to `bottom-right`. */
  position?: DevToolsPosition;
  /** 尚未保存语言偏好时使用的默认语言，省略则跟随浏览器。 */
  locale?: DevToolsLocale;
}

/**
 * Absolute path of the overlay module Vite compiles and serves.
 *
 * The plugin ships as `src/*.ts` in the workspace and as `dist/*.js` in the published
 * package (built with `preserveModules`), so the neighbour file keeps the same name
 * with the compiled extension. Both are probed instead of hardcoding `.ts`.
 */
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const CLIENT_MODULE_PATH = existsSync(join(MODULE_DIR, "client.ts"))
  ? join(MODULE_DIR, "client.ts")
  : join(MODULE_DIR, "client.js");
/** 文案也在宿主项目根目录之外，需要与入口一起监听。 */
const CLIENT_FILES = [
  CLIENT_MODULE_PATH,
  join(MODULE_DIR, CLIENT_MODULE_PATH.endsWith(".ts") ? "i18n.ts" : "i18n.js"),
];

/** Forward slashes on every platform: `/@fs` URLs use the POSIX form. */
function toPosixPath(path: string): string {
  return path.replace(/\\/g, "/");
}

/** One HTML tag as Vite's `transformIndexHtml` expects it. */
interface HtmlTag {
  tag: "script";
  attrs: Record<string, string>;
  injectTo: "head-prepend";
}

/**
 * The Vite hooks the overlay needs, detached from a plugin object so `vultro()` can
 * merge them into its own plugin (one entry in the `plugins` array).
 */
export interface DevToolsHooks {
  /** Activate for a development `serve`; also allows Vite to serve the module. */
  configResolved(config: DevToolsConfig): void;
  /** Inject the module script before the app's own scripts. */
  transformIndexHtml(): HtmlTag[];
  /**
   * Watch the overlay module.
   *
   * It lives next to the plugin — outside the app's Vite root — so Vite's own watcher
   * never sees it and keeps serving a stale transform after the overlay changes.
   */
  configureServer(server: DevToolsServer): void;
}

/** The slice of the Vite dev server these hooks touch. */
interface DevToolsServer {
  watcher?: {
    add(path: string): void;
    on(event: "change", listener: (file: string) => void): void;
  };
  moduleGraph?: { invalidateAll(): void };
  ws?: { send(payload: { type: "full-reload" }): void };
}

/** The slice of Vite's resolved config these hooks read / extend. */
interface DevToolsConfig {
  command: string;
  mode: string;
  base?: string;
  server?: { fs?: { allow?: string[] } };
}

/**
 * Resolve the plugin option into devtools options.
 *
 * `vultro()` accepts `devtools: boolean | VultroDevToolsOptions`, so one place has
 * to turn that union into "off" (`null`) or concrete options. Exported for tests:
 * the mapping is the only part of the merged-plugin plumbing that is pure.
 */
export function resolveDevToolsOptions(
  option: boolean | VultroDevToolsOptions | undefined,
): VultroDevToolsOptions | null {
  if (option === false) return null;
  if (option === true || option === undefined) return {};
  return option;
}

/**
 * 创建可独立调用的浮层钩子，供 `vultro()` 合并进现有插件。
 * 在开发环境注入入口，并将初始位置和默认语言传给客户端。
 */
export function createDevToolsHooks(
  options: VultroDevToolsOptions = {},
): DevToolsHooks {
  const { enabled = true, position = "bottom-right", locale } = options;
  /*
   * `vite build` never runs the injection, but `vite serve` is also used for
   * production previews and staging runs, where an overlay would be wrong. Both
   * facts are therefore checked when the config resolves.
   */
  let active = false;
  /** Vite's `base`, normalized with a leading and trailing slash. */
  let base = "/";

  return {
    configResolved(config) {
      active =
        enabled && config.command === "serve" && config.mode === "development";
      const resolvedBase = config.base ?? "/";
      base = `/${resolvedBase.replace(/^\/+|\/+$/g, "")}/`.replace(
        /^\/\/$/,
        "/",
      );
      if (!active) return;
      /*
       * The module lives next to this plugin (inside `node_modules`, or inside the
       * monorepo when linked), which Vite does not serve by default. Allowing the
       * directory lets the `/@fs` URL below reach Vite's own transform pipeline.
       */
      const allow = config.server?.fs?.allow;
      // Vite 在解析配置时已将 allow 条目规范化为正斜杠，并在每次请求时按正斜杠路径比较；
      // Windows 的 MODULE_DIR 含反斜杠，补齐转换，避免 /@fs 资源被 403 拒绝。
      const moduleDir = toPosixPath(MODULE_DIR);
      if (Array.isArray(allow) && !allow.includes(moduleDir))
        allow.push(moduleDir);
    },
    configureServer(server) {
      if (!active) return;
      const watcher = server.watcher;
      if (!watcher) return;
      for (const file of CLIENT_FILES) watcher.add(file);
      watcher.on("change", (file) => {
        if (!CLIENT_FILES.includes(file)) return;
        // Drop the cached transform and reload: the overlay is injected by URL, so a
        // plain HMR update cannot replace it.
        server.moduleGraph?.invalidateAll();
        server.ws?.send({ type: "full-reload" });
      });
    },
    transformIndexHtml() {
      if (!active) return [];
      const modulePath = toPosixPath(CLIENT_MODULE_PATH);
      /*
       * Cache buster: the overlay files are static and can be served with a long-lived
       * HTTP cache, so a page could keep running an older overlay after it changed.
       * Appending the file's mtime makes the browser fetch the new module exactly when
       * the file changes.
       */
      let version = "";
      try {
        version = String(Math.round(statSync(CLIENT_MODULE_PATH).mtimeMs));
      } catch {
        // A missing file only means "no cache buster"; Vite will report the 404.
      }
      const query = new URLSearchParams({ position });
      if (locale) query.set("locale", locale);
      if (version) query.set("v", version);
      return [
        {
          tag: "script",
          attrs: {
            // A real file URL, not a virtual module: Vite transpiles the TypeScript,
            // adds the sourcemap, caches it and reloads the page when it changes.
            type: "module",
            src: `${base}@fs${modulePath.startsWith("/") ? modulePath : `/${modulePath}`}?${query}`,
          },
          // Before the app's own scripts: the overlay patches `window.WebSocket`
          // and must do so before the client constructs one.
          injectTo: "head-prepend",
        },
      ];
    },
  };
}

/**
 * Standalone DevTools plugin (development only).
 *
 * Usually unnecessary: `vultro()` includes the overlay, so the only reason to call
 * this is a project that wants the overlay without the rest of the plugin (for
 * example a frontend-only app whose backend runs as a separate process).
 */
export function vultroDevTools(options: VultroDevToolsOptions = {}): Plugin {
  const hooks = createDevToolsHooks(options);
  return {
    name: "vultro:devtools",
    apply: "serve",
    configResolved(config) {
      hooks.configResolved(config);
    },
    configureServer(server) {
      hooks.configureServer(server);
    },
    transformIndexHtml() {
      return hooks.transformIndexHtml();
    },
  };
}
