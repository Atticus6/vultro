import { existsSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  loadConfigFromFile,
  type Plugin,
  type ResolvedConfig,
  type ViteDevServer,
} from "vite";
import {
  RESOLVED_VIRTUAL_ENTRY_ID,
  VIRTUAL_ENTRY_ID,
  renderVirtualEntry,
  workerFirstRoutes,
  type EntryRuntimeOptions,
} from "./entry.ts";
import { runCodegen, type CodegenFileStatus, type CodegenRunResult } from "./codegen.ts";
import { CodegenQueue, shouldTriggerCodegen } from "./watch.ts";

/**
 * `@vultro/vite-plugin`：在 `convex/` 源码变化时自动运行 `vultro codegen`。
 *
 * 解决的问题：
 * `convex/_generated/` 里的 `api.d.ts` / `api.js` / `dataModel.d.ts` 是由
 * `vultro codegen` 根据当前模块与 schema 推导出来的。开发时新增一个
 * `convex/messages.ts`、或者在 `schema.ts` 里加一张表，如果没有重新生成，
 * TypeScript 会报 “Property 'messages' does not exist”，运行时也拿不到新函数。
 *
 * 传统做法是另开一个终端跑 `vultro codegen --watch`，或者在每次改动后手动
 * 执行。这个插件把这一步接进 Vite：
 *
 * - dev：监听 `convex/`，变化后防抖生成，并把生成文件的变化交给 Vite 处理；
 * - build：构建前生成一次，避免 CI 里忘记跑 codegen；
 * - 生成失败只打印错误，不阻塞 dev server；用户修好后下一次保存会继续生成。
 *
 * 注意：这里**不做**业务代码检查（schema 合法性、类型错误等），那属于
 * `vultro check`。插件只关心「生成文件是否跟得上源码」。
 */

/** 插件选项。 */
export interface VultroPluginOptions {
  /**
   * 项目根目录（包含 `convex/` 的目录）。
   *
   * 默认使用 Vite 的 `root`。如果 `convex/` 不在 Vite root 下（例如 Vite
   * 只服务 `src/`），显式传入项目根目录，插件会从它定位 `convex/`。
   */
  root?: string;
  /** `convex/` 目录；默认 `<root>/convex`，相对路径按 `<root>` 解析。 */
  convexDir?: string;
  /** 透传 `vultro codegen --static-api`。 */
  staticApi?: boolean;
  /** 透传 `vultro codegen --static-data-model`。 */
  staticDataModel?: boolean;
  /**
   * 是否在生成后运行 TypeScript 检查（CLI 的 `--typecheck try`）。
   *
   * 默认 `false`。全量类型检查是秒级操作，放进保存流程会明显卡顿；
   * 需要严格检查请在提交前跑 `vultro check`。
   */
  typecheck?: boolean;
  /** 事件合并窗口，默认 120ms。 */
  debounceMs?: number;
  /** 构建前是否也生成一次，默认 `true`。 */
  build?: boolean;
  /**
   * 额外监听的目录（相对 `<root>` 或绝对路径）。
   *
   * 主要用于 Convex components：组件包的 `convex/` 不在当前项目里，
   * 修改组件函数后也需要重新生成挂载后的 `parent.child` API。
   */
  watch?: string[];
  /** `bun` 可执行文件，默认读取 `VULTRO_BUN` 或 "bun"。 */
  bunBinary?: string;
  /** CLI 入口覆盖；默认从 `@vultro/cli` 解析，测试时可指定。 */
  cliEntry?: string;
  /**
   * codegen 执行策略：
   * - `auto`（默认）：Bun 运行时直接调 CLI 的 `generate()` API（进程内），
   *   Node 运行时用独立子进程；
   * - `api`：强制进程内 API；
   * - `process`：强制子进程。
   *
   * Node 的 ESM 模块缓存无法失效，进程内重复 `import()` 会读到旧模块，
   * 因此默认只在 Bun 下走 API。
   */
  strategy?: "auto" | "api" | "process";
  /**
   * `vultro.config.ts` 的位置：
   * - 默认 `<root>/vultro.config.ts`；
   * - 传 `false` 关闭读取，完全使用插件自己的 `root` / `convexDir` 选项。
   *
   * 读取到的 `convexDir` / 入口路径会覆盖插件默认值，保证 codegen 和
   * `@vultro/cf/config` 的 `defineConfig` 用的是同一份项目结构。
   */
  configFile?: string | false;
  /**
   * 预加载的 `vultro.config.ts` 默认导出。
   *
   * `vite.config.ts` 里 `import vultroConfig from "./vultro.config.ts"` 后传进来，
   * 插件就能在 `configResolved` 阶段同步拿到 `convexDir` / 入口选项，
   * 赶在 Vite 解析虚拟入口之前完成注册。不传时按 `configFile` 异步读取。
   */
  config?: unknown;
  /** 打印「无变化」等细节日志。 */
  verbose?: boolean;
  /**
   * 每次生成结束后的回调，参数是 CLI 的结构化结果。
   *
   * 给集成测试等待生成完成用；业务侧也可以借此上报度量。
   */
  onGenerated?: (result: CodegenRunResult, context: { reason: CodegenReason }) => void;
  /** 生成失败时的回调；默认只把错误交给 Vite logger。 */
  onError?: (error: unknown) => void;
}

/** 触发来源，便于日志和测试区分首次 / 监听 / 构建。 */
export type CodegenReason = "startup" | "watch" | "build";

/** 运行时会参与打包的生成文件：它们变化后需要让 Vite 模块图失效。 */
const RUNTIME_GENERATED_FILES = new Set(["api.js", "server.js"]);

/**
 * `vultro.config.ts` 上挂载元数据的键，必须与
 * `@vultro/cf/config` 的 `VULTRO_CONFIG_METADATA_KEY` 一致。
 *
 * 这里按字符串读取而不是 import `@vultro/cf/config`：插件不需要把
 * `cf/config`（Cloudflare CLI）拖进自己的依赖图。
 */
const VULTRO_CONFIG_METADATA_KEY = "__vultro";

/** `defineConfig` 挂载在配置对象上的项目结构信息。 */
interface VultroConfigMetadata {
  rootDir: string;
  convexDir: string;
  entryPath: string;
  entryOptions?: EntryRuntimeOptions;
  generatedEntry: boolean;
}

/** 读取配置对象上的 Vultro 元数据；非 Vultro 配置返回 undefined。 */
function readVultroConfigMetadata(config: unknown): VultroConfigMetadata | undefined {
  if (!config || typeof config !== "object") return undefined;
  const value = (config as Record<string, unknown>)[VULTRO_CONFIG_METADATA_KEY];
  if (!value || typeof value !== "object") return undefined;
  return value as VultroConfigMetadata;
}

/**
 * 创建插件实例。
 *
 * 用法（`vite.config.ts`）：
 *
 * ```ts
 * import { vultroCodegen } from "@vultro/vite-plugin";
 *
 * export default defineConfig({
 *   plugins: [vultroCodegen(), react()],
 * });
 * ```
 *
 * 插件使用 `enforce: "pre"`，保证 dev server 启动时先完成一次生成，
 * 用户第一次请求页面时 `_generated/` 已经是最新的。
 */
export function vultroCodegen(options: VultroPluginOptions = {}): Plugin {
  let config: ResolvedConfig;
  let projectRoot = "";
  let convexDir = "";
  let server: ViteDevServer | undefined;
  let queue: CodegenQueue | undefined;
  let watcherHandler: ((event: string, file: string) => void) | undefined;
  /** 构建时 `buildStart` 会按环境被调用多次（client / ssr），只生成一次。 */
  let buildGenerated = false;
  /** `vultro.config.ts` 只加载一次（build 的多个环境共用同一份配置）。 */
  let vultroConfigLoaded = false;
  /** 从 vultro.config.ts 读取到的项目结构信息。 */
  let vultroMetadata: VultroConfigMetadata | undefined;
  /** 是否新增 / 删除了模块文件；虚拟入口的 import 列表需要重建。 */
  let moduleListChanged = false;

  /** 应用 `defineConfig` 挂载的元数据。 */
  const applyMetadata = (value: VultroConfigMetadata): void => {
    vultroMetadata = value;
    projectRoot = value.rootDir;
    convexDir = value.convexDir;
  };

  /**
   * 读取 `vultro.config.ts` 的默认导出。
   *
   * 优先使用 `vite.config.ts` 预加载的 `options.config`（同步、无时序问题）；
   * 没传时用 Vite 自己的 `loadConfigFromFile` 读取，配置文件是 TS，Vite 的
   * 加载器会先转译，不依赖 Node 的原生 TS 支持。
   */
  const loadVultroConfig = async (
    command: "serve" | "build",
    mode: string,
  ): Promise<unknown> => {
    if (options.config !== undefined) return options.config;
    if (options.configFile === false) return undefined;

    const configPath = resolve(projectRoot, options.configFile ?? "vultro.config.ts");
    if (!existsSync(configPath)) return undefined;

    const loaded = await loadConfigFromFile({ command, mode }, configPath, projectRoot);
    return loaded?.config;
  };

  /** 应用 `vultro.config.ts` 的元数据（不产生任何文件）。 */
  const applyVultroConfig = async (
    command: "serve" | "build",
    mode: string,
  ): Promise<void> => {
    if (vultroConfigLoaded) return;
    vultroConfigLoaded = true;

    try {
      const loaded = await loadVultroConfig(command, mode);
      const metadata = readVultroConfigMetadata(loaded);
      if (!metadata) return;

      applyMetadata(metadata);
      injectWranglerConfig(loaded, metadata, projectRoot);
    } catch (error) {
      // 配置本身写错时不能静默：把原始错误抛给 Vite，用户能看到堆栈。
      config?.logger.error(
        `[vultro] 读取 vultro.config.ts 失败：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw error;
    }
  };

  /** 执行一次生成，并按结果打印日志 / 让模块图失效。 */
  const runOnce = async (reason: CodegenReason): Promise<void> => {
    const result = await runCodegen({
      rootDir: projectRoot,
      staticApi: options.staticApi,
      staticDataModel: options.staticDataModel,
      typecheck: options.typecheck,
      bunBinary: options.bunBinary,
      cliEntry: options.cliEntry,
      strategy: options.strategy,
    });

    options.onGenerated?.(result, { reason });

    if (result.changed.length > 0) {
      const summary = result.changed
        .map((file) => `${file.fileName}(${file.status})`)
        .join(", ");
      config.logger.info(`[vultro] codegen ${result.durationMs}ms：${summary}`);
      // 只让「运行时文件」失效；`.d.ts` 变化不会影响 Vite 的模块图，
      // 交给编辑器的 TypeScript 语言服务自行刷新。
      if (server) {
        invalidateRuntimeModules(server, convexDir, result.changed);
        // 虚拟入口的 import 列表来自 convex/ 的静态扫描：新增 / 删除文件
        // 只有重新 load 才能反映出来，因此主动失效并让页面重新请求 Worker。
        const entryModule = server.moduleGraph.getModuleById(RESOLVED_VIRTUAL_ENTRY_ID);
        if (entryModule) server.moduleGraph.invalidateModule(entryModule);
        server.ws?.send?.({ type: "full-reload" });
      }
    } else if (options.verbose) {
      config.logger.info(`[vultro] codegen ${result.durationMs}ms：生成文件已是最新`);
    }
  };

  /** 把 codegen 错误转成可读信息；dev 下只提示，build 下由调用方抛出。 */
  const reportError = (error: unknown, fatal: boolean): void => {
    const message = error instanceof Error ? error.message : String(error);
    // 生成失败在 dev 是常态（正在编辑 schema、模块暂时缺 import），
    // 不应该让整个 dev server 退出；下次保存会重新尝试。
    config.logger.error(`[vultro] codegen 失败：${message}`);
    options.onError?.(error);
    if (fatal) throw error;
  };

  return {
    name: "vultro:codegen",
    // 先于其它插件完成首次生成，避免第一次 transform 读到过期类型。
    enforce: "pre",

    async config(userConfig, env) {
      // `vite.config.ts` 通常已经 import 了 vultro.config.ts；这里同步应用
      // 元数据，保证 Vite 解析虚拟入口前已经拿到 convexDir / entryOptions。
      projectRoot = resolve(options.root ?? userConfig.root ?? process.cwd());
      convexDir = join(projectRoot, "convex");
      await applyVultroConfig(env.command, env.mode);
      return null;
    },

    configResolved(resolved) {
      config = resolved;
      projectRoot = resolve(options.root ?? resolved.root);
      convexDir = options.convexDir
        ? resolve(projectRoot, options.convexDir)
        : join(projectRoot, "convex");

      // 预加载配置时同步应用：必须早于 Vite 解析虚拟入口。
      const preloaded = readVultroConfigMetadata(options.config);
      if (preloaded) applyMetadata(preloaded);
    },

    resolveId(source) {
      if (!vultroMetadata?.generatedEntry) return null;
      if (source === VIRTUAL_ENTRY_ID || source === vultroMetadata.entryPath) {
        return RESOLVED_VIRTUAL_ENTRY_ID;
      }
      return null;
    },

    load(id) {
      if (id !== RESOLVED_VIRTUAL_ENTRY_ID) return null;
      if (!vultroMetadata?.generatedEntry) return null;
      return renderVirtualEntry({
        rootDir: projectRoot,
        convexDir,
        entryOptions: vultroMetadata.entryOptions,
      });
    },

    async buildStart() {
      if (options.build === false) return;
      if (config.command !== "build") return;
      if (buildGenerated) return;
      buildGenerated = true;
      await applyVultroConfig(config.command, config.mode);
      try {
        await runOnce("build");
      } catch (error) {
        // 构建时生成失败必须中断：否则会发布一份与源码不匹配的 API。
        buildGenerated = false;
        reportError(error, true);
      }
    },

    async configureServer(devServer) {
      if (config.command !== "serve") return;
      server = devServer;
      await applyVultroConfig(config.command, config.mode);

      if (!existsSync(convexDir)) {
        // 不是 Convex 项目（或用户还没建目录）时静默跳过，避免给纯前端
        // 应用刷一条无意义的错误。
        if (options.verbose) {
          config.logger.info(`[vultro] 未找到 ${convexDir}，跳过 codegen`);
        }
        return;
      }

      queue = new CodegenQueue({
        debounceMs: options.debounceMs ?? 120,
        run: async () => {
          await runOnce("watch");
          // 新增 / 删除 convex 模块会改变虚拟入口的 import 列表。单靠
          // moduleGraph.invalidate 不足以让 Cloudflare Worker 环境重建，
          // 重启一次 dev server 最可靠（与手动改 vite.config 的行为一致）。
          if (moduleListChanged && server) {
            moduleListChanged = false;
            await server.restart();
          }
        },
        onError: (error) => reportError(error, false),
      });

      watcherHandler = (event, file) => {
        if (event !== "add" && event !== "change" && event !== "unlink") return;

        // chokidar 给的是绝对路径；先判断是否落在 convex/ 里，
        // 再看额外监听目录（组件包等）。
        const relativeToConvex = relative(convexDir, file);
        const inConvex =
          !relativeToConvex.startsWith("..") && !isAbsolute(relativeToConvex);
        if (inConvex) {
          if (shouldTriggerCodegen(relativeToConvex.split(sep).join("/"))) {
            if (event !== "change") moduleListChanged = true;
            queue?.schedule();
          }
          return;
        }

        for (const extra of options.watch ?? []) {
          const extraDir = resolve(projectRoot, extra);
          const relativeToExtra = relative(extraDir, file);
          if (relativeToExtra.startsWith("..") || isAbsolute(relativeToExtra)) continue;
          if (shouldTriggerCodegen(relativeToExtra.split(sep).join("/"))) {
            if (event !== "change") moduleListChanged = true;
            queue?.schedule();
            return;
          }
        }
      };

      devServer.watcher.add(convexDir);
      for (const extra of options.watch ?? []) {
        const extraDir = resolve(projectRoot, extra);
        if (existsSync(extraDir)) devServer.watcher.add(extraDir);
      }
      devServer.watcher.on("all", watcherHandler);

      // 启动时同步生成一次：`configureServer` 支持 async，Vite 会等它完成
      // 再开始处理首个请求，保证用户打开页面时 API 已经是最新的。
      try {
        await runOnce("startup");
      } catch (error) {
        reportError(error, false);
      }

      // 关闭 dev server 时释放计时器与 watcher 回调，避免热重启后重复生成。
      devServer.httpServer?.once("close", () => {
        if (watcherHandler) devServer.watcher.off("all", watcherHandler);
        queue?.dispose();
      });
    },
  };
}

/**
 * 把 `vultro.config.ts` 的 wrangler 配置注入给 `@cloudflare/vite-plugin`。
 *
 * 应用不再需要 `import vultroConfig`，也不需要给 `cloudflare()` 传 `config`：
 * - 先按 `entryOptions.prefix` 合并 Vultro 的 `run_worker_first` 路由；
 * - 把结果写到项目根目录的 `.vultro-wrangler.jsonc`（隐藏文件，已 gitignore；
 * - 设置 `CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH`，Cloudflare 插件在自己的
 *   `config` 钩子里会通过 `vite.loadEnv` 读到它。
 *
 * 为什么放在项目根目录而不是 `.wrangler/`：Cloudflare 插件按 **wrangler
 * 配置文件所在目录** 查找 `.dev.vars`；放到子目录会让项目根目录的
 * `.dev.vars` 失效。文件名刻意不叫 `wrangler.jsonc`，且已 gitignore。
 *
 * 本插件排在 `cloudflare()` 之前，所以环境变量一定先于它生效；最终部署
 * 配置在 `dist/play/wrangler.json`。
 */
function injectWranglerConfig(
  configObject: unknown,
  metadata: VultroConfigMetadata,
  rootDir: string,
): void {
  if (!configObject || typeof configObject !== "object") return;
  const wrangler = (configObject as { wrangler?: Record<string, unknown> }).wrangler;
  if (!wrangler) return;

  const assets =
    wrangler.assets && typeof wrangler.assets === "object"
      ? (wrangler.assets as Record<string, unknown>)
      : {};
  const existing = Array.isArray(assets.run_worker_first)
    ? (assets.run_worker_first as unknown[]).filter(
        (route): route is string => typeof route === "string",
      )
    : [];

  wrangler.assets = {
    ...assets,
    // 插件路由优先保留，应用显式配置的额外路径追加在后面。
    run_worker_first: [
      ...new Set([
        ...workerFirstRoutes(metadata.entryOptions?.prefix ?? ""),
        ...existing,
      ]),
    ],
  };

  const configPath = join(rootDir, ".vultro-wrangler.jsonc");
  writeFileSync(configPath, `${JSON.stringify(wrangler, null, 2)}\n`, "utf8");

  // Cloudflare 插件用 `vite.loadEnv(..., ["CLOUDFLARE_"])` 读取，因此这里
  // 设置进程环境变量即可，无需它暴露额外的插件选项。
  process.env.CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH = relative(rootDir, configPath)
    .split(sep)
    .join("/");
}

/**
 * 让新增 / 删除的 `api.js`、`server.js` 在 Vite 模块图里失效。
 *
 * 生成文件是「内容可能变化」的普通模块，Vite 自己的 watcher 也会捕获到；
 * 但我们在它之前就已经知道哪些文件变了，主动失效可以避免一次旧的
 * transform 结果被缓存。浏览器侧的完整刷新 / Worker 重启由
 * `@cloudflare/vite-plugin` 与 Vite 的 HMR 决定，这里不重复触发。
 */
function invalidateRuntimeModules(
  server: ViteDevServer,
  convexDir: string,
  changed: CodegenFileStatus[],
): void {
  const generatedDir = join(convexDir, "_generated");
  for (const file of changed) {
    if (!RUNTIME_GENERATED_FILES.has(file.fileName)) continue;
    const absolute = join(generatedDir, file.fileName);
    // Vite 在 Windows 上使用 `/` 作为模块 id 分隔符。
    for (const id of [absolute, absolute.split(sep).join("/")]) {
      const module = server.moduleGraph.getModuleById(id);
      if (module) server.moduleGraph.invalidateModule(module);
    }
  }
}

export default vultroCodegen;
export { runCodegen } from "./codegen.ts";
export type { CodegenFileStatus, CodegenRunResult } from "./codegen.ts";
export { CodegenQueue, shouldTriggerCodegen } from "./watch.ts";
