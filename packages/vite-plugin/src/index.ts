import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  build as viteBuild,
  loadConfigFromFile,
  type Plugin,
  type ResolvedConfig,
  type ViteDevServer,
} from "vite";
import { resolveVultroConfig, type VultroConfig } from "@vultro/core/config";
import {
  RESOLVED_VIRTUAL_ENTRY_ID,
  VIRTUAL_ENTRY_ID,
  renderVirtualEntry,
  workerFirstRoutes,
  type EntryRuntimeOptions,
} from "./entry.ts";
import {
  bundleCloudWorker,
  startWorkerd,
  type WorkerdInstance,
} from "@vultro/runtime-cloud";
import { writeBunEntry } from "./bun-dev.ts";
import {
  buildCloudProduction,
  installCloudDevProxy,
  writeCloudEntry,
  type CloudRuntimeConfig,
} from "./cloud-dev.ts";
import { writeNodeEntry } from "./node-dev.ts";
import { installRuntimeDev, type ViteRuntimeLike } from "./runtime-dev.ts";
import {
  readyAgentStatus,
  startAgentStatus,
  stopAgentStatus,
  waitUntilBackendReady,
} from "./agent-status.ts";
import { runCodegen, type CodegenFileStatus, type CodegenRunResult } from "./codegen.ts";
import { CodegenQueue, shouldTriggerCodegen } from "./watch.ts";
import {
  WASM_MODULE_PREFIX,
  loadWasmModuleCode,
  resolveWasmModuleId,
  wasmModulePlugin,
} from "./wasm.ts";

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
   * `@vultro/core/config` 的 `defineConfig` 用的是同一份项目结构。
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
 * `@vultro/core/config` 的 `VULTRO_CONFIG_METADATA_KEY` 一致。
 *
 * 这里按字符串读取而不是 import 具体常量：元数据只是插件和配置对象之间的
 * 约定，按字符串读取可以让插件不把 `@vultro/core/config` 的运行时值带进
 * 配置 bundle；真正的 resolver 仍然从 `@vultro/core/config` 引入。
 */
const VULTRO_CONFIG_METADATA_KEY = "__vultro";

/** 同一个进程只打印一次启动摘要（build 会创建多个 Vite environment）。 */
let vultroSummaryLogged = false;

/** `defineConfig` 挂载在配置对象上的项目结构信息。 */
interface VultroConfigMetadata {
  rootDir: string;
  convexDir: string;
  runtime?: "cloudflare" | "bun" | "node" | "cloud";
  entryPath: string;
  entryOptions?: EntryRuntimeOptions;
  generatedEntry: boolean;
  bun?: { port: number; hostname: string; dataDir: string };
  node?: { port: number; hostname: string; dataDir: string };
  /** Cloud（workerd）运行时的解析结果。 */
  cloud?: CloudRuntimeConfig;
  /** 启动横幅 / agent 状态展示的存储后端名。 */
  storageName?: string;
  /** 启动横幅 / agent 状态展示的文档存储后端名。 */
  docStoreName?: string;
  /**
   * `cloudflare.frameworkEntry` 的解析结果（绝对路径）。
   *
   * 存在时生成的虚拟入口会组合这个文件：prefix 下的请求交给 Vultro
   * 运行时，其余请求转发给它的 default export。
   */
  frameworkEntry?: string;
}

/** 读取配置对象上的 Vultro 元数据；非 Vultro 配置返回 undefined。 */
function readVultroConfigMetadata(config: unknown): VultroConfigMetadata | undefined {
  if (!config || typeof config !== "object") return undefined;
  const value = (config as Record<string, unknown>)[VULTRO_CONFIG_METADATA_KEY];
  if (!value || typeof value !== "object") return undefined;
  return value as VultroConfigMetadata;
}

/**
 * 让 `@cloudflare/vite-plugin` 的默认持久化目录（`<root>/.wrangler/state`）
 * 指向 Vultro 统一的 `<root>/.vultro/state`。
 *
 * 为什么用符号链接：该插件的 `persistState` 是创建插件时的选项，Vultro 不能
 * 在不依赖 / 不包裹用户插件的前提下改它。Miniflare 实际写入的路径是
 * `<root>/.wrangler/state/v3`，把 `.wrangler/state` 链接到 `.vultro/state`
 * 后，数据就落在统一的 `.vultro/` 里，与 Bun / Node 的
 * `.vultro/data.sqlite` + `.vultro/blobs` 共享同一套清理 / 备份流程。
 *
 * 已存在旧布局目录时会先把数据搬到 `.vultro/state`；如果两边都有数据则不
 * 覆盖，避免破坏用户状态。
 */
function ensureCloudflareStateLink(root: string): void {
  const legacy = join(root, ".wrangler", "state");
  const vultroState = join(root, ".vultro", "state");
  try {
    const stat = lstatSync(legacy);
    if (stat.isSymbolicLink()) {
      // 开发者可能清掉了 .vultro/；此时链接还在但目标没了，必须补回来。
      mkdirSync(vultroState, { recursive: true });
      return;
    }
    if (!existsSync(vultroState)) {
      mkdirSync(dirname(vultroState), { recursive: true });
      renameSync(legacy, vultroState);
    } else {
      return;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  mkdirSync(vultroState, { recursive: true });
  mkdirSync(dirname(legacy), { recursive: true });
  symlinkSync(vultroState, legacy, process.platform === "win32" ? "junction" : "dir");
}

/**
 * 创建插件实例。
 *
 * 用法（`vite.config.ts`）：
 *
 * ```ts
 * import { vultro } from "@vultro/vite-plugin";
 *
 * export default defineConfig({
 *   plugins: [vultro(), react()],
 * });
 * ```
 *
 * 插件使用 `enforce: "pre"`，保证 dev server 启动时先完成一次生成，
 * 用户第一次请求页面时 `_generated/` 已经是最新的。
 *
 * 插件不只做 codegen：还会生成虚拟入口、按 `vultro.config.ts` 的 runtime
 * 处理本地运行时和 WASM，因此对外统一叫 `vultro()`。
 */
export function vultro(options: VultroPluginOptions = {}): Plugin {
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
  /** runtime: "bun" / "node" 时直接挂在 Vite dev server 上。 */
  let devRuntime: ViteRuntimeLike | undefined;
  let devRuntimeEntry: string | undefined;
  let devRuntimeError: string | undefined;
  let runtimeDevCleanup: (() => void) | undefined;
  /** bun / node 构建时生成的服务器入口与是否已经完成打包。 */
  let serverBuildEntry: string | undefined;
  let serverBuilt = false;
  /** runtime: "cloud" 时托管本地 workerd 进程与 HTTP/WS 代理。 */
  let cloudServer: WorkerdInstance | undefined;
  let cloudGeneration = 0;
  let cloudDisposed = false;
  let cloudReloadChain: Promise<void> = Promise.resolve();
  let cloudDevEntry: string | undefined;
  let cloudDevError: string | undefined;
  let cloudProxyCleanup: (() => void) | undefined;
  let cloudBuildEntry: string | undefined;
  let cloudBuilt = false;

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
      if (!loaded) return;

      // 与 Nitro 相同的分层：配置文件只导出用户意图（defineConfig 是恒等
      // 函数），真正的默认值 / 平台预设 / 路径归一化在这里完成。
      //
      // 优先级：命令行（VULTRO_RUNTIME）> vultro.config.ts > 默认 node。
      const raw = loaded as VultroConfig;
      const override = readRuntimeOverride();
      const resolved = readVultroConfigMetadata(loaded)
        ? loaded
        : resolveVultroConfig(override ? { ...raw, runtime: override } : raw);
      const metadata = readVultroConfigMetadata(resolved);
      if (!metadata) return;

      applyMetadata(metadata);
      if (!vultroSummaryLogged) {
        vultroSummaryLogged = true;
        logVultroSummary(metadata);
      }
      // `mode` 区分 dev / build：dev 时注入本地免 token 的变量（见
      // injectWranglerConfig），生产构建的 wrangler 配置不受影响。
      injectWranglerConfig(resolved, metadata, projectRoot, mode);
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
    // `convex/` 不一定在 app 根目录下：play 的三个运行时 app 把业务代码
    // 放在 `packages/play-shared/convex`，通过 `vultro.config.ts` 的
    // `convexDir` 指向它。CLI 的 codegen 以「包含 convex/ 的项目目录」
    // 为输入，因此这里用 convexDir 的父目录，而不是 Vite 的 projectRoot。
    const codegenRoot = dirname(convexDir);
    const result = await runCodegen({
      rootDir: codegenRoot,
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

  /** 关闭当前 in-process runtime，准备重新加载。 */
  const disposeDevRuntime = async (): Promise<void> => {
    const runtime = devRuntime;
    devRuntime = undefined;
    if (runtime?.close) {
      try {
        await runtime.close();
      } catch (error) {
        config.logger.error(
          `[vultro] 关闭 dev runtime 失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  };

  /**
   * 通过 Vite 自己的 SSR 模块图加载 dev runtime。
   *
   * 与 Nitro 的 dev integration 一致：不另起进程，不经过 socket / proxy；
   * Vite middleware 直接调用 `runtime.handle`。
   */
  const reloadDevRuntime = async (devServer: ViteDevServer): Promise<void> => {
    await disposeDevRuntime();
    if (!devRuntimeEntry) return;
    try {
      const module = (await devServer.ssrLoadModule(
        `${devRuntimeEntry}?t=${Date.now()}`,
      )) as { runtime?: ViteRuntimeLike };
      if (!module.runtime) {
        throw new Error("dev entry 没有导出 runtime");
      }
      devRuntime = module.runtime;
      devRuntimeError = undefined;
    } catch (error) {
      devRuntimeError = error instanceof Error ? error.message : String(error);
      config.logger.error(`[vultro] 加载 dev runtime 失败：${devRuntimeError}`);
    }
  };

  /** 启动 Bun / Node 的 in-process runtime，并安装 middleware。 */
  const startDevRuntime = async (
    devServer: ViteDevServer,
    kind: "bun" | "node",
  ): Promise<void> => {
    if (kind === "bun" && typeof (globalThis as { Bun?: unknown }).Bun === "undefined") {
      devRuntimeError =
        'runtime: "bun" 需要 Vite 运行在 Bun 下；请使用 `vultro dev --bun`。';
      config.logger.error(`[vultro] ${devRuntimeError}`);
      return;
    }

    devRuntimeEntry =
      kind === "bun"
        ? writeBunEntry({
            rootDir: projectRoot,
            convexDir,
            entryOptions: vultroMetadata?.entryOptions,
            bun: vultroMetadata?.bun ?? {
              port: 0,
              hostname: "localhost",
              dataDir: ".vultro",
            },
            mode: "dev",
          })
        : writeNodeEntry({
            rootDir: projectRoot,
            convexDir,
            entryOptions: vultroMetadata?.entryOptions,
            node: vultroMetadata?.node ?? {
              port: 0,
              hostname: "localhost",
              dataDir: ".vultro",
            },
            mode: "dev",
          });

    if (!runtimeDevCleanup) {
      runtimeDevCleanup = installRuntimeDev(devServer, {
        getRuntime: () => devRuntime,
        getError: () => devRuntimeError,
        shouldHandle: (pathname) =>
          shouldProxyToVultro(pathname, vultroMetadata?.entryOptions?.prefix ?? ""),
      });
    }
    await reloadDevRuntime(devServer);
  };

  /** 停止当前正在运行的 workerd 实例（不改变 generation）。 */
  const stopCurrentCloudServer = async (): Promise<void> => {
    const current = cloudServer;
    cloudServer = undefined;
    if (current) {
      try {
        await current.stop();
      } catch (error) {
        config.logger.error(
          `[vultro] 关闭 cloud workerd 失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  };

  /** 关闭当前 workerd 子进程并作废在途与后续重载，准备退出。 */
  const disposeCloudDev = async (): Promise<void> => {
    cloudDisposed = true;
    cloudGeneration += 1;
    await stopCurrentCloudServer();
  };

  /** 串行打包 cloud-entry 并拉起本地 workerd 实例，避免并发重载或退出竞态泄漏子进程。 */
  const reloadCloudDev = async (): Promise<void> => {
    if (cloudDisposed) return;
    const generation = ++cloudGeneration;
    const run = async (): Promise<void> => {
      if (cloudDisposed || generation !== cloudGeneration) return;
      await stopCurrentCloudServer();
      if (cloudDisposed || generation !== cloudGeneration || !cloudDevEntry) return;
      const cloud = vultroMetadata?.cloud ?? {
        port: 8790,
        hostname: "127.0.0.1",
        dataDir: join(projectRoot, ".vultro"),
        r2: true,
        compatibilityDate: "2026-11-29",
        env: {},
      };
      const outDir = join(projectRoot, "node_modules", ".vultro", "cloud");
      const doDir = join(cloud.dataDir, "cloud", "do");
      const blobDir = join(cloud.dataDir, "cloud", "blobs");
      try {
        mkdirSync(doDir, { recursive: true });
        if (cloud.r2) mkdirSync(blobDir, { recursive: true });
        const bundled = await bundleCloudWorker({
          rootDir: projectRoot,
          outDir,
          capnpDir: outDir,
          entryFile: cloudDevEntry,
        });
        if (cloudDisposed || generation !== cloudGeneration) return;
        const trustLocalhost = !isExposedServerHost(config.server?.host);
        // workerd 的信任变量必须与 dev proxy 的守卫用同一个判定值：
        // 对外暴露 `--host` 时即使用户在 cloud.env 里误配了
        // VULTRO_TRUST_LOCALHOST 也要剔除，否则 LAN 客户端可以绕过
        // 非本机请求守卫直接拿到 workerd 的本地信任。
        const workerVars: Record<string, string> = { ...cloud.env };
        if (trustLocalhost) {
          workerVars.VULTRO_TRUST_LOCALHOST = "true";
        } else {
          delete workerVars.VULTRO_TRUST_LOCALHOST;
        }
        const instance = await startWorkerd({
          capnpPath: join(outDir, "workerd.capnp"),
          binaryPath: cloud.workerdBin,
          cwd: projectRoot,
          capnp: {
            name: "vultro-dev",
            modules: bundled.modules,
            compatibilityDate: cloud.compatibilityDate,
            listenAddress: "127.0.0.1:0",
            doStorageDir: doDir,
            r2Dir: cloud.r2 ? blobDir : false,
            vars: workerVars,
          },
        });
        // 在途启动期间若已触发新一轮重载或 dev server 关闭，立即停止过期实例防止孤儿进程。
        if (cloudDisposed || generation !== cloudGeneration) {
          await instance.stop();
          return;
        }
        cloudServer = instance;
        cloudDevError = undefined;
      } catch (error) {
        if (cloudDisposed || generation !== cloudGeneration) return;
        cloudDevError = error instanceof Error ? error.message : String(error);
        config.logger.error(`[vultro] 启动 cloud workerd 失败：${cloudDevError}`);
      }
    };
    cloudReloadChain = cloudReloadChain.then(run, run);
    await cloudReloadChain;
  };

  /** 启动 runtime: "cloud" 的 dev 代理与 workerd 实例。 */
  const startCloudDev = async (devServer: ViteDevServer): Promise<void> => {
    cloudDisposed = false;
    cloudDevEntry = vultroMetadata?.generatedEntry
      ? writeCloudEntry({
          rootDir: projectRoot,
          convexDir,
          entryOptions: vultroMetadata?.entryOptions,
        })
      : vultroMetadata?.entryPath;

    if (!cloudProxyCleanup) {
      cloudProxyCleanup = installCloudDevProxy(devServer, {
        getTargetPort: () => cloudServer?.port,
        getError: () => cloudDevError,
        shouldHandle: (pathname) =>
          shouldProxyToVultro(pathname, vultroMetadata?.entryOptions?.prefix ?? ""),
        isTrustLocalhost: () => !isExposedServerHost(config.server?.host),
        // 配置了 VULTRO_ADMIN_TOKEN 时对非本机请求做精确匹配校验，
        // 防止伪造凭据绕过 localhost-trust 守卫；token 只在内存中使用，不落日志。
        getAdminToken: () => vultroMetadata?.cloud?.env?.VULTRO_ADMIN_TOKEN,
      });
    }
    await reloadCloudDev();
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

      // 非 Cloudflare 运行时：把 `@cloudflare/vite-plugin` 的 hooks 全部移除，
      // 相当于让它在本次 Vite 生命周期里“失效”。这样同一个 vite.config.ts
      // 既能构建 Cloudflare Worker，也能在 runtime: "bun" 时只做普通前端构建。
      if (vultroMetadata && vultroMetadata.runtime !== "cloudflare") {
        disableCloudflarePlugins(userConfig.plugins);
      }

      if (vultroMetadata?.runtime === "bun" || vultroMetadata?.runtime === "node") {
        // 与 Cloudflare 构建对齐：前端资源进 dist/client，服务端进 dist/server。
        // dev 时 `ssrLoadModule` 需要把 workspace 里的 @vultro TS 源码一起
        // 转译，不能按 node_modules 直接外部化。
        return {
          // outDir 从 projectRoot（插件配置的项目根）解析成绝对路径，而不是
          // 相对 Vite root：当插件 options.root 与 Vite root 不一致时，
          // 相对路径会落到错误的目录。两者一致时输出位置不变。
          build: { outDir: join(projectRoot, "dist/client"), emptyOutDir: true },
          ...(env.command === "serve"
            ? {
                ssr: {
                  // workspace 的 @vultro TS 源码 + 带 WASM 的 npm 包都要经过
                  // Vite 转换；Node 不能直接 import `.wasm` 文件。
                  noExternal: [/^@vultro\//, /password-hash-wasm/, /@convex-dev\/auth/],
                },
              }
            : {}),
        };
      }

      if (vultroMetadata?.runtime === "cloud") {
        return {
          // 同上：从 projectRoot 解析，避免相对 Vite root 的歧义。
          build: { outDir: join(projectRoot, "dist/client"), emptyOutDir: true },
        };
      }

      return null;
    },

    configResolved(resolved) {
      config = resolved;
      projectRoot = resolve(options.root ?? resolved.root);

      // 预加载配置时同步应用：必须早于 Vite 解析虚拟入口。
      const preloaded = readVultroConfigMetadata(options.config);
      if (preloaded) {
        applyMetadata(preloaded);
      } else if (vultroMetadata) {
        // `config` 钩子已经通过 `applyVultroConfig()` 读到了
        // `vultro.config.ts` 的元数据。这里不能再用默认的
        // `<projectRoot>/convex` 覆盖它——拆分后的 play app 把 `convex/`
        // 放在 `packages/play-shared`，`convexDir` 是配置里的绝对路径。
        applyMetadata(vultroMetadata);
      } else {
        convexDir = options.convexDir
          ? resolve(projectRoot, options.convexDir)
          : join(projectRoot, "convex");
      }

      // Cloudflare dev 由用户自己调用 cloudflare()（默认 persistState），
      // 这里把它的默认目录重定向到 .vultro/state。configResolved 早于所有
      // configureServer 钩子，不依赖插件在 plugins 数组里的先后顺序。
      if (vultroMetadata?.runtime === "cloudflare" && resolved.command === "serve") {
        ensureCloudflareStateLink(resolved.root);
      }
    },

    async resolveId(source, importer) {
      // Bun / Node 无法直接 import `.wasm`，统一转成内嵌的 WebAssembly.Module。
      // Cloudflare 的 workerd 禁止动态编译，必须保留原生 `.wasm` 导入，
      // 因此这里按 `vultro.config.ts` 的 runtime 自动切换。
      if (vultroMetadata?.runtime === "bun" || vultroMetadata?.runtime === "node") {
        const wasmId = await resolveWasmModuleId(source, importer, (src, imp) =>
          this.resolve(src, imp, { skipSelf: true }),
        );
        if (wasmId) return wasmId;
      }
      if (!vultroMetadata?.generatedEntry) return null;
      if (source === VIRTUAL_ENTRY_ID || source === vultroMetadata.entryPath) {
        return RESOLVED_VIRTUAL_ENTRY_ID;
      }
      return null;
    },

    load(id) {
      const wasmCode = loadWasmModuleCode(id);
      if (wasmCode !== null) {
        this.addWatchFile(id.slice(WASM_MODULE_PREFIX.length));
        return wasmCode;
      }
      if (id !== RESOLVED_VIRTUAL_ENTRY_ID) return null;
      if (!vultroMetadata?.generatedEntry) return null;
      return renderVirtualEntry({
        rootDir: projectRoot,
        convexDir,
        entryOptions: vultroMetadata.entryOptions,
        frameworkEntry: vultroMetadata.frameworkEntry,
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

      if (vultroMetadata?.runtime === "bun" && vultroMetadata.bun) {
        serverBuildEntry = writeBunEntry({
          rootDir: projectRoot,
          convexDir,
          entryOptions: vultroMetadata.entryOptions,
          bun: vultroMetadata.bun,
          mode: "build",
        });
      } else if (vultroMetadata?.runtime === "node" && vultroMetadata.node) {
        serverBuildEntry = writeNodeEntry({
          rootDir: projectRoot,
          convexDir,
          entryOptions: vultroMetadata.entryOptions,
          node: vultroMetadata.node,
          mode: "build",
        });
      } else if (vultroMetadata?.runtime === "cloud") {
        cloudBuildEntry = vultroMetadata.generatedEntry
          ? writeCloudEntry({
              rootDir: projectRoot,
              convexDir,
              entryOptions: vultroMetadata.entryOptions,
            })
          : vultroMetadata.entryPath;
      }
    },

    async closeBundle() {
      if (config.command !== "build") return;

      if (cloudBuildEntry && !cloudBuilt) {
        cloudBuilt = true;
        config.logger.info(`[vultro] building server (cloud / worker)`);
        await buildCloudProduction({
          rootDir: projectRoot,
          entryFile: cloudBuildEntry,
          logLevel: config.logLevel,
        });
        config.logger.info(`[vultro] server -> dist/server/index.js`);
        return;
      }

      // Bun / Node 服务端构建：把生成的入口打成 dist/server/index.js。
      // 使用与 Vite 客户端相同的 logLevel，保证服务端产物、chunk 大小和耗时
      // 都完整打印出来（此前用 warn 级别导致日志缺失）。
      if (serverBuilt || !serverBuildEntry) return;
      serverBuilt = true;

      config.logger.info(
        `[vultro] building server (${vultroMetadata?.runtime ?? "unknown"})`,
      );
      await viteBuild({
        configFile: false,
        root: projectRoot,
        logLevel: config.logLevel,
        // 嵌套构建不会继承主配置的插件；WASM 需要单独挂载。
        plugins: [wasmModulePlugin()],
        // workspace 包是 TS 源码（@vultro/runtime-node、@vultro/core ...），
        // Node 不能直接 import；构建时强制打进 bundle。
        //
        // 运行时只执行已经构建好的项目模块，不再需要动态代码执行沙箱。
        ssr: { noExternal: [/^@vultro\//] },
        build: {
          ssr: serverBuildEntry,
          outDir: join(projectRoot, "dist/server"),
          emptyOutDir: false,
          target: "esnext",
          sourcemap: true,
          rollupOptions: {
            output: { entryFileNames: "index.js" },
          },
        },
      });
      config.logger.info(`[vultro] server -> dist/server/index.js`);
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
          const runtimeKind = vultroMetadata?.runtime;
          if (server && (runtimeKind === "bun" || runtimeKind === "node")) {
            // in-process runtime 直接重新加载 dev 入口；不需要重启 Vite，
            // 也不需要重新创建子进程 / socket。
            moduleListChanged = false;
            await reloadDevRuntime(server);
          } else if (server && runtimeKind === "cloud") {
            moduleListChanged = false;
            if (vultroMetadata?.generatedEntry) {
              cloudDevEntry = writeCloudEntry({
                rootDir: projectRoot,
                convexDir,
                entryOptions: vultroMetadata.entryOptions,
              });
            }
            await reloadCloudDev();
            server.ws?.send?.({ type: "full-reload" });
          } else if (moduleListChanged && server) {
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

        // 自定义 Cloud 入口只监听入口文件本身（这里）与 convex/（上面）。
        // 入口 import 的其它依赖文件**不会**自动触发 workerd 重载——如需
        // 在依赖变化时重建，必须把对应目录显式加入插件 options.watch。
        // 这是有意保留的约束：自动监听任意依赖树需要遍历打包模块图，
        // 代价和误报都不可控，自定义入口用户按需声明监听范围即可。
        const customCloudEntry =
          vultroMetadata?.runtime === "cloud" &&
          !vultroMetadata.generatedEntry &&
          vultroMetadata.entryPath
            ? resolve(vultroMetadata.entryPath)
            : undefined;
        if (customCloudEntry && resolve(file) === customCloudEntry) {
          void reloadCloudDev().then(() => {
            server?.ws?.send?.({ type: "full-reload" });
          });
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
      if (
        vultroMetadata?.runtime === "cloud" &&
        !vultroMetadata.generatedEntry &&
        vultroMetadata.entryPath &&
        existsSync(vultroMetadata.entryPath)
      ) {
        devServer.watcher.add(vultroMetadata.entryPath);
      }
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

      if (vultroMetadata?.runtime === "bun") {
        await startDevRuntime(devServer, "bun");
      } else if (vultroMetadata?.runtime === "node") {
        await startDevRuntime(devServer, "node");
      } else if (vultroMetadata?.runtime === "cloud") {
        await startCloudDev(devServer);
      }

      // agent/status.json：让外部脚本 / agent 感知 dev server 的存活与就绪。
      // CF 没有 dataDir 配置，统一用项目根目录的 `.vultro/`（与 Miniflare
      // 持久化根一致）；Bun / Node / Cloud 用各自配置里的 dataDir。
      const agentDataDir =
        vultroMetadata?.runtime === "bun"
          ? vultroMetadata.bun?.dataDir
          : vultroMetadata?.runtime === "node"
            ? vultroMetadata.node?.dataDir
            : vultroMetadata?.runtime === "cloud"
              ? vultroMetadata.cloud?.dataDir
              : vultroMetadata?.runtime === "cloudflare"
                ? join(projectRoot, ".vultro")
                : undefined;
      const agentRuntime = vultroMetadata?.runtime ?? "cloudflare";
      let agentStopped = false;
      if (agentDataDir) {
        // 信号兜底：SIGTERM / SIGINT 时同步写 `stopped: true`。
        // 异常路径（CF 插件在信号处理里直接退出）不会触发 httpServer 的
        // close 事件，只靠 `once("close")` 会留下 `stopped: false`。
        // writeFileSync 是同步的，本处理器一定能在进程退出前完成写入。
        for (const signal of ["SIGTERM", "SIGINT"] as const) {
          process.once(signal, () => {
            agentStopped = true;
            if (agentDataDir) stopAgentStatus(agentDataDir);
            void disposeCloudDev();
          });
        }
        // resolvedUrls 在 listen 之后才可用；让出一拍再取地址。
        void Promise.resolve().then(async () => {
          await new Promise<void>((resolveTick) => {
            const timer = setTimeout(resolveTick, 0);
            (timer as unknown as { unref?: () => void }).unref?.();
          });
          const backendUrl = withRoutePrefix(
            resolveDevServerUrl(devServer),
            vultroMetadata?.entryOptions?.prefix,
          );
          if (!agentStopped) {
            startAgentStatus(agentDataDir, {
              pid: process.pid,
              runtime: agentRuntime,
              storage: vultroMetadata?.storageName,
              docStore: vultroMetadata?.docStoreName,
              // backendUrl 含路由前缀：API 在 `<backendUrl>/api/*`，
              // health 在 `<backendUrl>/health`。
              backendUrl,
            });
            // 就绪后置 ready=true；超时保持 false，由消费方结合 pid 判断。
            if (
              await waitUntilBackendReady(backendUrl, {
                // dev server 已关时立即放弃轮询，避免退出后再写状态。
                isCancelled: () => agentStopped,
              })
            ) {
              if (!agentStopped) readyAgentStatus(agentDataDir);
            }
          }
        });
      }

      // 关闭 dev server 时释放计时器、watcher 回调与后端运行时。
      devServer.httpServer?.once("close", () => {
        agentStopped = true;
        if (agentDataDir) stopAgentStatus(agentDataDir);
        if (watcherHandler) devServer.watcher.off("all", watcherHandler);
        queue?.dispose();
        runtimeDevCleanup?.();
        runtimeDevCleanup = undefined;
        cloudProxyCleanup?.();
        cloudProxyCleanup = undefined;
        void disposeDevRuntime();
        void disposeCloudDev();
      });
    },
  };
}

/** 判断 Vite server.host 是否面向非回环地址监听（例如 `--host` / `0.0.0.0`）。 */
function isExposedServerHost(host: string | boolean | undefined): boolean {
  if (host === undefined || host === false) return false;
  if (host === true) return true;
  const normalized = host.trim().toLowerCase();
  return normalized !== "localhost" && normalized !== "127.0.0.1" && normalized !== "::1";
}

/**
 * 启动 / 打包时打印运行时、文件存储与文档存储摘要。
 *
 * 只在配置解析完成后调用一次；TTY 下使用颜色和边框，CI / 重定向时退化为
 * 纯文本，避免日志里出现控制字符。
 */
function logVultroSummary(metadata: VultroConfigMetadata): void {
  const rows: Array<[string, string]> = [
    ["runtime", metadata.runtime ?? "unknown"],
    ["storage", metadata.storageName ?? "unknown"],
    ["docstore", metadata.docStoreName ?? "unknown"],
  ];
  const labelWidth = Math.max(...rows.map(([label]) => label.length));
  const color = process.stdout.isTTY && !process.env.NO_COLOR;
  const paint = (code: string, value: string) =>
    color ? `\x1b[${code}m${value}\x1b[0m` : value;
  const valueWidth = Math.max(...rows.map(([, value]) => value.length));
  // 行内容是 `│ label  value │`；内宽 = 两侧空格 + label + 2 空格 + value。
  const inner = labelWidth + valueWidth + 4;
  const title = " Vultro ";
  const top = `  ${paint("2", "╭─")}${paint("1;38;5;208", title)}${paint(
    "2",
    `${"─".repeat(Math.max(0, inner - 1 - title.length))}╮`,
  )}`;
  const lines = rows.map(([label, value]) => {
    const paddedLabel = label.padEnd(labelWidth);
    const paddedValue = value.padEnd(valueWidth);
    return `  ${paint("2", "│")} ${paint("2", paddedLabel)}  ${paint(
      "36",
      paddedValue,
    )} ${paint("2", "│")}`;
  });
  const footer = `  ${paint("2", `╰${"─".repeat(inner)}╯`)}`;
  console.log([top, ...lines, footer].join("\n"));
}

/** 读取 CLI 传入的运行时覆盖（`vultro dev --cf` 等）。 */
function readRuntimeOverride(): "cloudflare" | "bun" | "node" | "cloud" | undefined {
  const value = process.env.VULTRO_RUNTIME;
  return value === "cloudflare" ||
    value === "bun" ||
    value === "node" ||
    value === "cloud"
    ? value
    : undefined;
}

/**
 * 解析 dev server 的对外地址（agent/status.json 的 `backendUrl`）。
 *
 * Bun / Node 的运行时直接挂在 Vite dev server 的 middleware 上，Cloudflare
 * 的 workerd 也由 Vite 托管。因此三个运行时的后端地址都是 dev server
 * 本身，API 路径是 `<backendUrl><prefix>/...`。
 */
function resolveDevServerUrl(devServer: ViteDevServer): string {
  const local = devServer.resolvedUrls?.local?.[0];
  if (local) return local.replace(/\/+$/, "");
  // resolvedUrls 尚未就绪时（理论上不会走到），按配置端口推导。
  const port = devServer.config.server?.port ?? 5173;
  return `http://localhost:${port}`;
}

/**
 * 给 dev server 地址拼上路由前缀（幂等）。
 *
 * agent/status.json 的 `backendUrl` 是「后端 API 的根」，即 `<prefix>` 挂载点：
 * API 在 `<backendUrl>/api/*`，health 在 `<backendUrl>/health`。
 */
function withRoutePrefix(baseUrl: string, prefix?: string): string {
  const trimmed = (prefix ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) return baseUrl;
  const withSlash = `/${trimmed}`;
  if (baseUrl === withSlash || baseUrl.endsWith(withSlash)) return baseUrl;
  return `${baseUrl}${withSlash}`;
}

/**
 * 把根目录的 `.dev.vars*` / `.env*` 镜像到缓存目录。
 *
 * Cloudflare 插件按 wrangler 配置文件所在目录查找本地变量；配置文件移到
 * `node_modules/.vultro` 后，用符号链接保持根目录文件仍然生效。符号链接失败
 * （例如 Windows 权限不足）时退化为复制。
 */
function mirrorDevVars(rootDir: string, targetDir: string): void {
  let names: string[];
  try {
    names = readdirSync(rootDir).filter(
      (name) =>
        !name.endsWith(".example") &&
        (name === ".dev.vars" ||
          name.startsWith(".dev.vars.") ||
          name === ".env" ||
          name.startsWith(".env.")),
    );
  } catch {
    return;
  }

  for (const name of names) {
    const source = join(rootDir, name);
    const target = join(targetDir, name);
    try {
      if (existsSync(target)) rmSync(target, { force: true, recursive: true });
      symlinkSync(source, target, "file");
    } catch {
      try {
        copyFileSync(source, target);
      } catch {
        // 忽略单个文件的镜像失败，避免阻断构建。
      }
    }
  }
}

/**
 * 把 `vultro.config.ts` 的 wrangler 配置注入给 `@cloudflare/vite-plugin`。
 *
 * 应用不再需要 `import vultroConfig`，也不需要给 `cloudflare()` 传 `config`：
 * - 先按 `entryOptions.prefix` 合并 Vultro 的 `run_worker_first` 路由；
 * - 把结果写到 `node_modules/.vultro/vultro-wrangler.jsonc`（与 `.vite` 一样
 *   属于缓存目录；
 * - 设置 `CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH`，Cloudflare 插件在自己的
 *   `config` 钩子里会通过 `vite.loadEnv` 读到它。
 *
 * Cloudflare 插件按 **wrangler 配置文件所在目录** 查找 `.dev.vars`；
 * 因此这里会把项目根目录的 `.dev.vars*` / `.env*` 以符号链接镜像到缓存目录，
 * 保证 `.dev.vars` 仍然生效。
 *
 * 本插件排在 `cloudflare()` 之前，所以环境变量一定先于它生效；最终部署
 * 配置在 `dist/play/wrangler.json`。
 */
function injectWranglerConfig(
  configObject: unknown,
  metadata: VultroConfigMetadata,
  rootDir: string,
  mode: string,
): void {
  if (!configObject || typeof configObject !== "object") return;
  if (metadata.runtime === "bun") return;
  const wrangler = (configObject as { wrangler?: Record<string, unknown> }).wrangler;
  if (!wrangler) return;

  // 本地开发直接放行系统接口：dev 的 workerd 里只有本机的 Vite 代理能连到
  // DO，伪造 Host 头的公网请求到不了这里。只注入到 dev 模式的配置里，
  // 生产构建的 wrangler.json 不带这个变量，部署后仍需 admin token。
  if (metadata.runtime === "cloudflare" && mode === "development") {
    const vars = (wrangler.vars ??= {}) as Record<string, string>;
    vars.VULTRO_TRUST_LOCALHOST = "true";
  }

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
    // frameworkEntry 组合模式下，静态资源保持 assets-first：请求命中
    // 静态文件时直接由 Cloudflare Assets 托管（TanStack Start 官方
    // Cloudflare 集成的行为），未命中的路径落到 Worker，由自定义入口
    // 按 prefix 拆分路由。SPA 回退会让自定义入口的页面路由永远拿不到
    // 请求（被 index.html 吞掉），必须关闭。
    ...(metadata.frameworkEntry
      ? { ...assets, not_found_handling: "none" as const }
      : {}),
    // 插件路由优先保留，应用显式配置的额外路径追加在后面。
    run_worker_first: [
      ...new Set([
        ...workerFirstRoutes(metadata.entryOptions?.prefix ?? ""),
        ...existing,
      ]),
    ],
  };

  const directory = join(rootDir, "node_modules", ".vultro");
  mkdirSync(directory, { recursive: true });
  const configPath = join(directory, "vultro-wrangler.jsonc");
  writeFileSync(configPath, `${JSON.stringify(wrangler, null, 2)}\n`, "utf8");
  mirrorDevVars(rootDir, directory);

  // Cloudflare 插件用 `vite.loadEnv(..., ["CLOUDFLARE_"])` 读取，因此这里
  // 设置进程环境变量即可，无需它暴露额外的插件选项。
  process.env.CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH = relative(rootDir, configPath)
    .split(sep)
    .join("/");
}

/** 判断请求路径是否属于 Vultro 的 API / 系统接口。 */
export function shouldProxyToVultro(pathname: string, prefix: string): boolean {
  const normalized = prefix.trim().replace(/^\/+|\/+$/g, "");
  if (normalized) {
    const base = `/${normalized}`;
    return (
      pathname === base ||
      pathname.startsWith(`${base}/`) ||
      pathname.startsWith(`${base}?`)
    );
  }
  return workerFirstRoutes("").some((route) =>
    new RegExp(
      `^${route.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\*/g, ".*")}`,
    ).test(pathname),
  );
}

/**
 * 递归展开 Vite 的 plugins 数组（允许插件数组嵌套）。
 *//**
 * 递归展开 Vite 的 plugins 数组（允许插件数组嵌套）。
 */
function flattenPlugins(input: unknown, output: unknown[] = []): unknown[] {
  if (!Array.isArray(input)) {
    if (input) output.push(input);
    return output;
  }
  for (const entry of input) flattenPlugins(entry, output);
  return output;
}

/**
 * 让 `@cloudflare/vite-plugin` 在非 Cloudflare 运行时失效。
 *
 * 为什么不是在 vite.config 里条件展开 `cloudflare()`：应用只写一份配置，
 * 运行时由 `vultro.config.ts` 决定。Vite 在运行 `config` 钩子之前就完成了
 * `apply` 过滤，因此这里直接删除插件对象上的全部 hook；后续阶段
 * （`configResolved` / `configureServer` / `buildStart` / transform ...）
 * 读取到的就是空对象，等价于插件不存在。
 */
export function disableCloudflarePlugins(plugins: unknown): void {
  for (const plugin of flattenPlugins(plugins)) {
    if (!plugin || typeof plugin !== "object") continue;
    const record = plugin as Record<string, unknown>;
    if (typeof record.name !== "string") continue;
    if (!record.name.startsWith("vite-plugin-cloudflare")) continue;

    for (const key of Object.keys(record)) {
      if (key === "name" || key === "apply" || key === "enforce") continue;
      const value = record[key];
      if (typeof value === "function") {
        // 不能直接 delete：Vite 在 config 钩子循环开始时就缓存了插件列表，
        // 轮到它时会对 `undefined` 调 `.call()`。用 no-op 替换最安全。
        record[key] = () => undefined;
      } else if (value && typeof value === "object" && "handler" in value) {
        record[key] = {
          ...(value as Record<string, unknown>),
          handler: () => undefined,
        };
      }
    }
  }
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

export default vultro;
export { runCodegen } from "./codegen.ts";
export type { CodegenFileStatus, CodegenRunResult } from "./codegen.ts";
export { CodegenQueue, shouldTriggerCodegen } from "./watch.ts";
export { wasmModulePlugin } from "./wasm.ts";
