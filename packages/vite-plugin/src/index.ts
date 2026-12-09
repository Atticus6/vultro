import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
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
import {
  cloudflarePluginMajor,
  resolveVultroConfig,
  resolveWranglerConfig,
  toCloudflareConfig,
  workerFirstRoutes,
  type VultroConfig,
} from "@vultro/core/config";
import {
  RESOLVED_VIRTUAL_ENTRY_ID,
  VIRTUAL_ENTRY_ID,
  renderVirtualEntry,
  type EntryRuntimeOptions,
} from "./entry.ts";
import {
  bundleCloudWorker,
  startWorkerd,
  type WorkerdInstance,
} from "@vultro/runtime-cloud";
import { writeBunEntry } from "./bun-dev.ts";
import {
  DEFAULT_DASHBOARD_URL,
  LOCAL_ADMIN_KEY,
  buildDashboardUrl,
  printDashboardLine,
} from "./dashboard-link.ts";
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
import {
  createDevToolsHooks,
  resolveDevToolsOptions,
  type VultroDevToolsOptions,
} from "@vultro/devtools/vite";

/**
 * `@vultro/vite-plugin`: runs `vultro codegen` automatically whenever sources in
 * `convex/` change.
 *
 * The problem it solves:
 * `api.d.ts` / `api.js` / `dataModel.d.ts` inside `convex/_generated/` are
 * derived by `vultro codegen` from the current modules and schema. While
 * developing, adding a `convex/messages.ts` or a table in `schema.ts` without
 * regenerating makes TypeScript report "Property 'messages' does not exist", and
 * the runtime cannot see the new function either.
 *
 * The traditional workaround is a second terminal running
 * `vultro codegen --watch`, or running it by hand after every edit. This plugin
 * wires that step into Vite:
 *
 * - dev: watch `convex/`, regenerate after a debounce, and hand the changed
 *   generated files to Vite;
 * - build: generate once before building, so CI cannot forget to run codegen;
 * - a failed generation only logs an error and never blocks the dev server; the
 *   next save after the fix keeps generating.
 *
 * Note: this does **not** check business code (schema validity, type errors,
 * ...) — that belongs to `vultro check`. The plugin only cares whether the
 * generated files keep up with the sources.
 */

/** Plugin options. */
export interface VultroPluginOptions {
  /**
   * Project root (the directory that contains `convex/`).
   *
   * Defaults to Vite's `root`. When `convex/` is not under the Vite root (for
   * example Vite only serves `src/`), pass the project root explicitly and the
   * plugin locates `convex/` from there.
   */
  root?: string;
  /** The `convex/` directory; defaults to `<root>/convex`, relative paths resolve against `<root>`. */
  convexDir?: string;
  /** Passed through to `vultro codegen --static-api`. */
  staticApi?: boolean;
  /** Passed through to `vultro codegen --static-data-model`. */
  staticDataModel?: boolean;
  /**
   * Whether to run a TypeScript check after generating (the CLI's
   * `--typecheck try`).
   *
   * Defaults to `false`. A full type check takes seconds, which would make every
   * save feel sluggish; run `vultro check` before committing when strict
   * checking is needed.
   */
  typecheck?: boolean;
  /** Event coalescing window, 120ms by default. */
  debounceMs?: number;
  /** Whether to also generate once before building; `true` by default. */
  build?: boolean;
  /**
   * Extra directories to watch (relative to `<root>`, or absolute).
   *
   * Mostly for Convex components: a component package keeps its `convex/`
   * outside the current project, yet editing its functions still has to
   * regenerate the mounted `parent.child` API.
   */
  watch?: string[];
  /** The `bun` executable; defaults to `VULTRO_BUN`, then `"bun"`. */
  bunBinary?: string;
  /** CLI entry override; resolved from `@vultro/cli` by default and overridable in tests. */
  cliEntry?: string;
  /**
   * codegen execution strategy:
   * - `auto` (default): on Bun, call the CLI's `generate()` API in-process; on
   *   Node, use a separate child process;
   * - `api`: force the in-process API;
   * - `process`: force a child process.
   *
   * Node cannot invalidate its ESM module cache, so a repeated in-process
   * `import()` would pick up stale modules; that is why the API path is only
   * used on Bun by default.
   */
  strategy?: "auto" | "api" | "process";
  /**
   * Location of `vultro.config.ts`:
   * - defaults to `<root>/vultro.config.ts`;
   * - `false` disables reading it and relies purely on the plugin's own
   *   `root` / `convexDir` options.
   *
   * The `convexDir` / entry path read from the config override the plugin
   * defaults, so codegen and `defineConfig` from `@vultro/core/config` see the
   * same project layout.
   */
  configFile?: string | false;
  /**
   * Preloaded default export of `vultro.config.ts`.
   *
   * Import it as `import vultroConfig from "./vultro.config.ts"` in
   * `vite.config.ts` and pass it here, and the plugin reads `convexDir` / entry
   * options synchronously in `configResolved`, registering before Vite resolves
   * the virtual entry. When omitted, it is loaded asynchronously from
   * `configFile`.
   */
  config?: unknown;
  /**
   * Hosted dashboard printed under Vite's own `Local:` line.
   *
   * Defaults to `https://dashboard-embedded.vultro.app/`. The printed link carries
   * the dev server address (route prefix included) and, while local trust is on, a
   * placeholder admin key, so the dashboard signs in on open instead of showing the
   * login form. Point it at your own deployment of `apps/dashboard-self-hosted`, or
   * pass `false` to print nothing.
   */
  dashboardUrl?: string | false;
  /** Log detail messages such as "no changes". */
  verbose?: boolean;
  /**
   * Called after every generation with the CLI's structured result.
   *
   * Integration tests use it to wait for a generation to finish; applications
   * can report metrics from it too.
   */
  onGenerated?: (result: CodegenRunResult, context: { reason: CodegenReason }) => void;
  /** Called when generation fails; by default the error only goes to the Vite logger. */
  onError?: (error: unknown) => void;
  /**
   * In-app DevTools overlay (development only), on by default.
   *
   * The overlay records the client's live traffic — queries, mutations, actions,
   * subscriptions, durations and log lines — and is not part of any build. Pass
   * `false` to turn it off, `true` (the default) to keep the defaults, or an object
   * to choose its dock corner:
   *
   * ```ts
   * vultro({ devtools: { position: "bottom-left" } })
   * ```
   *
   * It is merged into this plugin rather than added separately, so the common
   * `plugins: [vultro()]` setup needs no second entry. `vultroDevTools()` remains
   * exported for projects that want the overlay on its own.
   */
  devtools?: boolean | VultroDevToolsOptions;
}

/** What triggered the run, so logs and tests can tell startup / watch / build apart. */
export type CodegenReason = "startup" | "watch" | "build";

/** Generated files that end up in the bundle: Vite's module graph must be invalidated when they change. */
const RUNTIME_GENERATED_FILES = new Set(["api.js", "server.js"]);

/**
 * Key under which `vultro.config.ts` metadata is attached; it must match
 * `VULTRO_CONFIG_METADATA_KEY` in `@vultro/core/config`.
 *
 * The key is spelled out as a string instead of importing the constant: the
 * metadata is only a convention between the plugin and the config object, and a
 * plain string keeps `@vultro/core/config` runtime values out of the config
 * bundle. The real resolver is still imported from `@vultro/core/config`.
 */
const VULTRO_CONFIG_METADATA_KEY = "__vultro";

/** Print the startup summary once per process (a build creates several Vite environments). */
let vultroSummaryLogged = false;

/** Project layout information that `defineConfig` attaches to the config object. */
interface VultroConfigMetadata {
  rootDir: string;
  convexDir: string;
  runtime?: "cloudflare" | "bun" | "node" | "cloud";
  entryPath: string;
  entryOptions?: EntryRuntimeOptions;
  generatedEntry: boolean;
  bun?: { port: number; hostname: string; dataDir: string };
  node?: { port: number; hostname: string; dataDir: string };
  /** Resolved settings of the Cloud (workerd) runtime. */
  cloud?: CloudRuntimeConfig;
  /** Storage backend name shown in the startup banner / agent status. */
  storageName?: string;
  /** Document store backend name shown in the startup banner / agent status. */
  docStoreName?: string;
  /**
   * Resolved (absolute) path of `cloudflare.frameworkEntry`.
   *
   * When present, the generated virtual entry composes that file: requests under
   * the prefix go to the Vultro runtime, everything else is forwarded to its
   * default export.
   */
  frameworkEntry?: string;
}

/** Reads the Vultro metadata off a config object; returns undefined for non-Vultro configs. */
function readVultroConfigMetadata(config: unknown): VultroConfigMetadata | undefined {
  if (!config || typeof config !== "object") return undefined;
  const value = (config as Record<string, unknown>)[VULTRO_CONFIG_METADATA_KEY];
  if (!value || typeof value !== "object") return undefined;
  return value as VultroConfigMetadata;
}

/**
 * Points the Cloudflare dev persist directory at Vultro's unified
 * `<root>/.vultro/state`.
 *
 * Why a symlink: the plugin's `persistState` is an option fixed when the plugin
 * is created and Vultro cannot change it without depending on or wrapping the
 * user's plugin. Plugin v2 writes to `<root>/.cloudflare/state`, so that path is
 * linked to `.vultro/state`; the old `.wrangler/state` layout is migrated too so
 * upgrading does not lose local data.
 *
 * When a directory in the old layout already exists, its data is moved to
 * `.vultro/state` first; if both sides hold data, nothing is overwritten, so the
 * user's state survives.
 */
function ensureCloudflareStateLink(root: string): void {
  const legacyCandidates = [
    join(root, ".cloudflare", "state"),
    join(root, ".wrangler", "state"),
  ];
  for (const legacy of legacyCandidates) linkStateDirectory(legacy, root);
}

/** Links one persist directory at `<root>/.vultro/state` (migrating old data). */
function linkStateDirectory(legacy: string, root: string): void {
  const vultroState = join(root, ".vultro", "state");
  try {
    const stat = lstatSync(legacy);
    if (stat.isSymbolicLink()) {
      // The developer may have deleted .vultro/; the link survives but its target is gone, so recreate it.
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
 * Creates a plugin instance.
 *
 * Usage (`vite.config.ts`):
 *
 * ```ts
 * import { vultro } from "@vultro/vite-plugin";
 *
 * export default defineConfig({
 *   plugins: [vultro(), react()],
 * });
 * ```
 *
 * The plugin uses `enforce: "pre"` so the first generation finishes while the
 * dev server starts, and `_generated/` is already current when the user opens
 * the first page.
 *
 * It does more than codegen: it also generates the virtual entry and handles the
 * local runtime and WASM according to the runtime in `vultro.config.ts`, which
 * is why the single public entry is simply `vultro()`.
 */
export function vultro(options: VultroPluginOptions = {}): Plugin {
  /*
   * The DevTools overlay is part of this plugin, not a second entry in the
   * `plugins` array: `resolveDevToolsOptions` turns `devtools` into either `null`
   * (off) or concrete options, and the hooks are merged below.
   */
  const devtoolsOptions = resolveDevToolsOptions(options.devtools);
  const devtools = devtoolsOptions ? createDevToolsHooks(devtoolsOptions) : null;

  let config: ResolvedConfig;
  let projectRoot = "";
  let convexDir = "";
  let server: ViteDevServer | undefined;
  let queue: CodegenQueue | undefined;
  let watcherHandler: ((event: string, file: string) => void) | undefined;
  /** `buildStart` runs once per environment (client / ssr) during a build, so generate only once. */
  let buildGenerated = false;
  /** `vultro.config.ts` is loaded once; every build environment shares the same config. */
  let vultroConfigLoaded = false;
  /** Project layout read from vultro.config.ts. */
  let vultroMetadata: VultroConfigMetadata | undefined;
  /** Whether module files were added / removed; the virtual entry's import list must be rebuilt. */
  let moduleListChanged = false;
  /** For runtime: "bun" / "node", the dev runtime mounts directly on the Vite dev server. */
  let devRuntime: ViteRuntimeLike | undefined;
  let devRuntimeEntry: string | undefined;
  let devRuntimeError: string | undefined;
  let runtimeDevCleanup: (() => void) | undefined;
  /** Server entry generated for bun / node builds, and whether it has been bundled. */
  let serverBuildEntry: string | undefined;
  let serverBuilt = false;
  /** For runtime: "cloud", owns the local workerd process and the HTTP/WS proxy. */
  let cloudServer: WorkerdInstance | undefined;
  let cloudGeneration = 0;
  let cloudDisposed = false;
  let cloudReloadChain: Promise<void> = Promise.resolve();
  let cloudDevEntry: string | undefined;
  let cloudDevError: string | undefined;
  let cloudProxyCleanup: (() => void) | undefined;
  let cloudBuildEntry: string | undefined;
  let cloudBuilt = false;
  /** Last dashboard link printed, so a dev-server restart does not repeat it. */
  let printedDashboardUrl = "";

  /** Applies the metadata `defineConfig` attached. */
  const applyMetadata = (value: VultroConfigMetadata): void => {
    vultroMetadata = value;
    projectRoot = value.rootDir;
    convexDir = value.convexDir;
  };

  /**
   * Reads the default export of `vultro.config.ts`.
   *
   * `options.config` preloaded by `vite.config.ts` is preferred (synchronous, no
   * ordering issues); otherwise Vite's own `loadConfigFromFile` reads it, which
   * transpiles the TypeScript config first and therefore does not depend on
   * Node's native TS support.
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

  /** Applies the metadata from `vultro.config.ts` (writes no files). */
  const applyVultroConfig = async (
    command: "serve" | "build",
    mode: string,
  ): Promise<void> => {
    if (vultroConfigLoaded) return;
    vultroConfigLoaded = true;

    try {
      const loaded = await loadVultroConfig(command, mode);
      if (!loaded) return;

      // Same layering as Nitro: the config file only exports user intent
      // (defineConfig is the identity function), while defaults, platform presets
      // and path normalization happen here.
      //
      // Priority: CLI (VULTRO_RUNTIME) > vultro.config.ts > default node.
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
      // `@cloudflare/vite-plugin` v2 and `cf deploy` read `cloudflare.config.ts`
      // before Vite runs, and that file must not import workspace TS (the dev
      // worker runner cannot load it). Writing a self-contained literal here keeps
      // `vultro.config.ts` the single source of truth without changing its API.
      if (metadata.runtime === "cloudflare") {
        const major = cloudflarePluginMajor(projectRoot);
        if (major === 2) {
          // v2 reads `cloudflare.config.ts` and emits a Build Output for `cf deploy`.
          delete process.env.CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH;
          writeCloudflareConfigFile(resolved, projectRoot);
        } else {
          // v1 (or undetectable install) keeps the wrangler config path so older
          // projects and `wrangler deploy` continue to work unchanged.
          writeWranglerConfigFile(resolved, metadata, projectRoot, mode);
        }
      }
    } catch (error) {
      // A broken config must not fail silently: rethrow the original error so the
      // user sees the stack trace in Vite.
      config?.logger.error(
        `[vultro] failed to load vultro.config.ts: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw error;
    }
  };

  /** Runs one generation, then logs and invalidates modules based on the result. */
  const runOnce = async (reason: CodegenReason): Promise<void> => {
    // `convex/` is not necessarily under the app root: each play runtime app
    // keeps its business code in `plays/play-shared/convex` and points at it with
    // `convexDir` in `vultro.config.ts`. The CLI's codegen takes "the project
    // directory that contains convex/" as input, hence the parent of convexDir
    // rather than Vite's projectRoot.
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
      config.logger.info(`[vultro] codegen ${result.durationMs}ms: ${summary}`);
      // Only invalidate "runtime files"; `.d.ts` changes never affect Vite's
      // module graph, so the editor's TypeScript language service picks them up
      // on its own.
      if (server) {
        invalidateRuntimeModules(server, convexDir, result.changed);
        // The virtual entry's import list comes from a static scan of convex/:
        // added / removed files only show up after a reload, so invalidate it
        // eagerly and make the page request the worker again.
        const entryModule = server.moduleGraph.getModuleById(RESOLVED_VIRTUAL_ENTRY_ID);
        if (entryModule) server.moduleGraph.invalidateModule(entryModule);
        server.ws?.send?.({ type: "full-reload" });
      }
    } else if (options.verbose) {
      config.logger.info(
        `[vultro] codegen ${result.durationMs}ms: generated files already up to date`,
      );
    }
  };

  /** Closes the current in-process runtime ahead of a reload. */
  const disposeDevRuntime = async (): Promise<void> => {
    const runtime = devRuntime;
    devRuntime = undefined;
    if (runtime?.close) {
      try {
        await runtime.close();
      } catch (error) {
        config.logger.error(
          `[vultro] failed to close dev runtime: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  };

  /**
   * Loads the dev runtime through Vite's own SSR module graph.
   *
   * Like Nitro's dev integration: no extra process and no socket / proxy; the
   * Vite middleware calls `runtime.handle` directly.
   */
  const reloadDevRuntime = async (devServer: ViteDevServer): Promise<void> => {
    await disposeDevRuntime();
    if (!devRuntimeEntry) return;
    try {
      const module = (await devServer.ssrLoadModule(
        `${devRuntimeEntry}?t=${Date.now()}`,
      )) as { runtime?: ViteRuntimeLike };
      if (!module.runtime) {
        throw new Error("dev entry does not export runtime");
      }
      devRuntime = module.runtime;
      devRuntimeError = undefined;
    } catch (error) {
      devRuntimeError = error instanceof Error ? error.message : String(error);
      config.logger.error(`[vultro] failed to load dev runtime: ${devRuntimeError}`);
    }
  };

  /** Starts the Bun / Node in-process runtime and installs the middleware. */
  const startDevRuntime = async (
    devServer: ViteDevServer,
    kind: "bun" | "node",
  ): Promise<void> => {
    if (kind === "bun" && typeof (globalThis as { Bun?: unknown }).Bun === "undefined") {
      devRuntimeError =
        'runtime: "bun" requires Vite to run under Bun; use `vultro dev --bun`.';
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

  /** Stops the workerd instance that is currently running (leaves the generation alone). */
  const stopCurrentCloudServer = async (): Promise<void> => {
    const current = cloudServer;
    cloudServer = undefined;
    if (current) {
      try {
        await current.stop();
      } catch (error) {
        config.logger.error(
          `[vultro] failed to stop cloud workerd: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  };

  /** Stops the workerd child process, invalidating in-flight and later reloads, and prepares to exit. */
  const disposeCloudDev = async (): Promise<void> => {
    cloudDisposed = true;
    cloudGeneration += 1;
    await stopCurrentCloudServer();
  };

  /** Bundles cloud-entry and starts a local workerd instance serially, so concurrent reloads or an exit race cannot leak child processes. */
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
        // workerd's trust variable must be decided exactly like the dev proxy's
        // guard: when `--host` exposes the server, a VULTRO_TRUST_LOCALHOST
        // misconfigured in cloud.env is stripped too, otherwise LAN clients could
        // bypass the non-local request guard and get workerd's local trust
        // directly.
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
        // If a new reload or a dev server shutdown happened while starting, stop
        // the stale instance at once so no process is orphaned.
        if (cloudDisposed || generation !== cloudGeneration) {
          await instance.stop();
          return;
        }
        cloudServer = instance;
        cloudDevError = undefined;
      } catch (error) {
        if (cloudDisposed || generation !== cloudGeneration) return;
        cloudDevError = error instanceof Error ? error.message : String(error);
        config.logger.error(`[vultro] failed to start cloud workerd: ${cloudDevError}`);
      }
    };
    cloudReloadChain = cloudReloadChain.then(run, run);
    await cloudReloadChain;
  };

  /** Starts the runtime: "cloud" dev proxy and its workerd instance. */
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
        // When VULTRO_ADMIN_TOKEN is configured, non-local requests are checked
        // with an exact match so forged credentials cannot bypass the
        // localhost-trust guard; the token stays in memory and is never logged.
        getAdminToken: () => vultroMetadata?.cloud?.env?.VULTRO_ADMIN_TOKEN,
      });
    }
    await reloadCloudDev();
  };

  /**
   * Prints the hosted dashboard deep link once the dev server knows its address.
   *
   * The credential is the `local` placeholder while local trust is on, which is the
   * dev default: requests from this machine reach the system endpoints without a
   * token, so the real `VULTRO_ADMIN_TOKEN` never has to be written into the
   * terminal or the link. `runtime: "cloud"` is the only case that can lose that
   * trust (when `--host` exposes the port, the plugin strips
   * `VULTRO_TRUST_LOCALHOST`), so there the configured token is used instead; when
   * none is configured the link is printed without a key and the dashboard shows its
   * login form.
   */
  const printDashboardLink = (backendUrl: string): void => {
    if (options.dashboardUrl === false) return;
    const trustLocalhost =
      vultroMetadata?.runtime === "cloud"
        ? !isExposedServerHost(config.server?.host)
        : true;
    const adminKey = trustLocalhost
      ? LOCAL_ADMIN_KEY
      : (vultroMetadata?.cloud?.env?.VULTRO_ADMIN_TOKEN ??
        process.env.VULTRO_ADMIN_TOKEN ??
        "");
    const url = buildDashboardUrl(
      options.dashboardUrl ?? DEFAULT_DASHBOARD_URL,
      backendUrl,
      adminKey,
    );
    if (url === printedDashboardUrl) return;
    printedDashboardUrl = url;
    printDashboardLine(url);
  };

  /** Turns a codegen error into readable output; dev only reports it, build lets the caller throw. */
  const reportError = (error: unknown, fatal: boolean): void => {
    const message = error instanceof Error ? error.message : String(error);
    // Failed generations are normal in dev (schema mid-edit, a module missing an
    // import for the moment), so they must not take the whole dev server down;
    // the next save tries again.
    config.logger.error(`[vultro] codegen failed: ${message}`);
    options.onError?.(error);
    if (fatal) throw error;
  };

  return {
    name: "vultro:codegen",
    // Finish the first generation before other plugins, so the first transform
    // never sees stale types.
    enforce: "pre",

    async config(userConfig, env) {
      // `vite.config.ts` usually imports vultro.config.ts already; apply its
      // metadata synchronously here so convexDir / entryOptions exist before Vite
      // resolves the virtual entry.
      projectRoot = resolve(options.root ?? userConfig.root ?? process.cwd());
      convexDir = join(projectRoot, "convex");
      await applyVultroConfig(env.command, env.mode);

      // Non-Cloudflare runtimes: strip every `@cloudflare/vite-plugin` hook,
      // which effectively disables it for this Vite lifecycle. The same
      // vite.config.ts can then build a Cloudflare Worker and also act as a plain
      // frontend build when runtime: "bun".
      if (vultroMetadata && vultroMetadata.runtime !== "cloudflare") {
        disableCloudflarePlugins(userConfig.plugins);
      }

      if (vultroMetadata?.runtime === "bun" || vultroMetadata?.runtime === "node") {
        // Aligned with Cloudflare builds: frontend assets go to dist/client and
        // the server to dist/server. In dev, `ssrLoadModule` has to transpile the
        // workspace's @vultro TS sources too, so they cannot be externalized as
        // node_modules.
        return {
          // outDir resolves against projectRoot (the plugin's project root) into
          // an absolute path instead of staying relative to the Vite root: when
          // options.root differs from the Vite root a relative path would land in
          // the wrong directory. When both agree, the output location is unchanged.
          build: { outDir: join(projectRoot, "dist/client"), emptyOutDir: true },
          ...(env.command === "serve"
            ? {
                ssr: {
                  // Both the workspace's @vultro TS sources and npm packages with
                  // WASM have to go through Vite; Node cannot import `.wasm` files.
                  noExternal: [/^@vultro\//, /password-hash-wasm/, /@convex-dev\/auth/],
                },
              }
            : {}),
        };
      }

      if (vultroMetadata?.runtime === "cloud") {
        return {
          // Same as above: resolve from projectRoot to avoid the Vite root ambiguity.
          build: { outDir: join(projectRoot, "dist/client"), emptyOutDir: true },
        };
      }

      return null;
    },

    configResolved(resolved) {
      config = resolved;
      // Only enables the overlay for a development `serve`; every other command or
      // mode leaves it inactive.
      devtools?.configResolved(resolved);
      projectRoot = resolve(options.root ?? resolved.root);

      // Apply a preloaded config synchronously: this must happen before Vite
      // resolves the virtual entry.
      const preloaded = readVultroConfigMetadata(options.config);
      if (preloaded) {
        applyMetadata(preloaded);
      } else if (vultroMetadata) {
        // The `config` hook already read `vultro.config.ts` metadata through
        // `applyVultroConfig()`. It must not be overwritten with the default
        // `<projectRoot>/convex` here — the split play apps keep `convex/` in
        // `plays/play-shared`, so `convexDir` is an absolute path from the config.
        applyMetadata(vultroMetadata);
      } else {
        convexDir = options.convexDir
          ? resolve(projectRoot, options.convexDir)
          : join(projectRoot, "convex");
      }

      // Cloudflare dev calls cloudflare() itself (with the default
      // persistState); redirect its default directory to .vultro/state here.
      // configResolved runs before every configureServer hook, so this does not
      // depend on plugin order in the plugins array.
      if (vultroMetadata?.runtime === "cloudflare" && resolved.command === "serve") {
        ensureCloudflareStateLink(resolved.root);
      }
    },

    async resolveId(source, importer) {
      // Bun / Node cannot import `.wasm` directly, so it becomes an inlined
      // WebAssembly.Module. Cloudflare's workerd forbids dynamic compilation and
      // must keep the native `.wasm` import, so this switches on the runtime from
      // `vultro.config.ts`.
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
        // A failed generation during a build must abort, otherwise the published
        // API would not match the sources.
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

      // Bun / Node server build: bundle the generated entry into
      // dist/server/index.js. It uses the same logLevel as the Vite client build
      // so server output, chunk sizes and timings are all printed (a previous warn
      // level hid those logs).
      if (serverBuilt || !serverBuildEntry) return;
      serverBuilt = true;

      config.logger.info(
        `[vultro] building server (${vultroMetadata?.runtime ?? "unknown"})`,
      );
      await viteBuild({
        configFile: false,
        root: projectRoot,
        logLevel: config.logLevel,
        // A nested build does not inherit the main config's plugins; WASM has to
        // be mounted separately.
        plugins: [wasmModulePlugin()],
        // Workspace packages are TS sources (@vultro/runtime-node, @vultro/core,
        // ...) that Node cannot import directly; bundle them here.
        //
        // At runtime only already-built project modules are executed, so no
        // dynamic code execution sandbox is needed anymore.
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

    /** Injects the DevTools module script; empty unless the overlay is active. */
    transformIndexHtml() {
      return devtools?.transformIndexHtml() ?? [];
    },

    async configureServer(devServer) {
      if (config.command !== "serve") return;
      server = devServer;
      await applyVultroConfig(config.command, config.mode);

      if (!existsSync(convexDir)) {
        // Skip silently when this is not a Convex project (or the directory does
        // not exist yet), so a plain frontend app is not spammed with a meaningless
        // error.
        if (options.verbose) {
          config.logger.info(`[vultro] ${convexDir} not found, skipping codegen`);
        }
        return;
      }

      queue = new CodegenQueue({
        debounceMs: options.debounceMs ?? 120,
        run: async () => {
          await runOnce("watch");
          // Adding / removing convex modules changes the virtual entry's import
          // list. moduleGraph.invalidate alone cannot make the Cloudflare Worker
          // environment rebuild, so restarting the dev server is the most reliable
          // option (the same thing happens after editing vite.config by hand).
          const runtimeKind = vultroMetadata?.runtime;
          if (server && (runtimeKind === "bun" || runtimeKind === "node")) {
            // The in-process runtime just reloads its dev entry; no Vite restart
            // and no new child process / socket is needed.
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

        // chokidar reports absolute paths; first check whether the file is under
        // convex/, then look at the extra watch directories (component packages,
        // ...).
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

        // A custom Cloud entry only watches the entry file itself (here) and
        // convex/ (above). Other files the entry imports do **not** trigger a
        // workerd reload automatically — to rebuild on dependency changes, add
        // those directories to the plugin's options.watch explicitly.
        // The constraint is intentional: watching an arbitrary dependency tree
        // means walking the bundled module graph, with unbounded cost and false
        // positives, so custom-entry users declare the watch scope they need.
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

      // Generate once on startup: `configureServer` may be async and Vite waits
      // for it before serving the first request, so the API is already current
      // when the user opens the page.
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

      // agent/status.json: lets external scripts / agents observe whether the dev
      // server is alive and ready. CF has no dataDir option, so it uses the
      // project-root `.vultro/` (the same root as Miniflare's persistence);
      // Bun / Node / Cloud use the dataDir from their own config.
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
        // Signal fallback: write `stopped: true` synchronously on SIGTERM /
        // SIGINT. The abnormal path (the CF plugin exiting straight from its signal
        // handler) never fires the httpServer close event, so relying on
        // `once("close")` alone would leave `stopped: false` behind.
        // writeFileSync is synchronous, so this handler always completes before the
        // process exits.
        for (const signal of ["SIGTERM", "SIGINT"] as const) {
          process.once(signal, () => {
            agentStopped = true;
            if (agentDataDir) stopAgentStatus(agentDataDir);
            void disposeCloudDev();
          });
        }
      }
      // This runs even when the runtime has no data directory: the dashboard link is
      // worth printing for every deployment, the agent status file is not.
      void Promise.resolve().then(async () => {
        // resolvedUrls only exist once the socket is listening, and Vite prints its
        // "ready / Local:" banner in the microtask right after that; waiting for the
        // socket and then one macrotask puts the dashboard line underneath it.
        await whenServerListening(devServer);
        await nextMacrotask();
        // Only print the dashboard link when the real address is known: a unit-test
        // stub or a server that failed to listen must not advertise a made-up port.
        const resolvedUrl = devServer.resolvedUrls?.local?.[0];
        const backendUrl = withRoutePrefix(
          resolvedUrl ? resolvedUrl.replace(/\/+$/, "") : resolveDevServerUrl(devServer),
          vultroMetadata?.entryOptions?.prefix,
        );
        if (agentStopped) return;
        if (resolvedUrl) printDashboardLink(backendUrl);
        if (!agentDataDir) return;
        startAgentStatus(agentDataDir, {
          pid: process.pid,
          runtime: agentRuntime,
          storage: vultroMetadata?.storageName,
          docStore: vultroMetadata?.docStoreName,
          // backendUrl includes the route prefix: the API is at
          // `<backendUrl>/api/*` and health at `<backendUrl>/health`.
          backendUrl,
        });
        // Set ready=true once up; on timeout it stays false and the consumer
        // decides using pid.
        if (
          await waitUntilBackendReady(backendUrl, {
            // Give up polling as soon as the dev server closed, so no status is
            // written after exit.
            isCancelled: () => agentStopped,
          })
        ) {
          if (!agentStopped) readyAgentStatus(agentDataDir);
        }
      });

      // Release timers, the watcher callback and backend runtimes when the dev
      // server closes.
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

/** Resolves once the dev server's HTTP socket is listening (immediately when it already is). */
function whenServerListening(devServer: ViteDevServer): Promise<void> {
  const httpServer = devServer.httpServer;
  if (!httpServer || httpServer.listening) return Promise.resolve();
  return new Promise<void>((resolveListening) => {
    httpServer.once("listening", () => resolveListening());
  });
}

/** Resolves on the next macrotask, i.e. after Vite's queued microtasks have run. */
function nextMacrotask(): Promise<void> {
  return new Promise<void>((resolveTick) => {
    const timer = setTimeout(resolveTick, 0);
    (timer as unknown as { unref?: () => void }).unref?.();
  });
}

/** Whether Vite's server.host listens on a non-loopback address (e.g. `--host` / `0.0.0.0`). */
function isExposedServerHost(host: string | boolean | undefined): boolean {
  if (host === undefined || host === false) return false;
  if (host === true) return true;
  const normalized = host.trim().toLowerCase();
  return normalized !== "localhost" && normalized !== "127.0.0.1" && normalized !== "::1";
}

/**
 * Prints the runtime, file storage and document store summary at startup / build
 * time.
 *
 * Called once after config resolution; it draws colors and a border on a TTY and
 * degrades to plain text for CI / redirected output, so logs never contain
 * control characters.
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
  // A row looks like `│ label  value │`; inner width = both pads + label + 2 spaces + value.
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

/** Reads the runtime override passed by the CLI (`vultro dev --cf` and friends). */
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
 * Resolves the dev server's public address (the `backendUrl` in
 * agent/status.json).
 *
 * Bun / Node runtimes mount directly on the Vite dev server middleware, and the
 * Cloudflare workerd is hosted by Vite as well. Every runtime's backend address is
 * therefore the dev server itself, with API paths at
 * `<backendUrl><prefix>/...`.
 */
function resolveDevServerUrl(devServer: ViteDevServer): string {
  const local = devServer.resolvedUrls?.local?.[0];
  if (local) return local.replace(/\/+$/, "");
  // fall back to the configured port when resolvedUrls is not ready (which should
  // not happen).
  // `config` is absent on the lightweight dev-server stubs used by unit tests.
  const port = devServer.config?.server?.port ?? 5173;
  return `http://localhost:${port}`;
}

/**
 * Appends the route prefix to the dev server address (idempotently).
 *
 * The `backendUrl` in agent/status.json is the root of the backend API, i.e. the
 * `<prefix>` mount point: the API is at `<backendUrl>/api/*` and health at
 * `<backendUrl>/health`.
 */
function withRoutePrefix(baseUrl: string, prefix?: string): string {
  const trimmed = (prefix ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) return baseUrl;
  const withSlash = `/${trimmed}`;
  if (baseUrl === withSlash || baseUrl.endsWith(withSlash)) return baseUrl;
  return `${baseUrl}${withSlash}`;
}

/**
 * Writes the wrangler config for `@cloudflare/vite-plugin` v1.
 *
 * v1 has no Build Output: it reads a wrangler config whose path is passed through
 * `CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH`, so the file is regenerated on every dev
 * start / build. Kept alongside the v2 writer so the same app works with either
 * plugin major without touching `vultro.config.ts`.
 */
function writeWranglerConfigFile(
  resolved: unknown,
  metadata: VultroConfigMetadata,
  rootDir: string,
  mode: string,
): void {
  const wrangler = resolveWranglerConfig(resolved as never, {
    trustLocalhost: mode === "development",
  });
  const directory = join(rootDir, "node_modules", ".vultro");
  mkdirSync(directory, { recursive: true });
  const configPath = join(directory, "vultro-wrangler.jsonc");
  writeFileSync(configPath, JSON.stringify(wrangler, null, 2) + "\n", "utf8");
  mirrorDevVars(rootDir, directory);

  // v1 reads it through `vite.loadEnv(..., ["CLOUDFLARE_"])`, so the process
  // environment variable is the documented hand-off; there is no plugin option.
  process.env.CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH = relative(rootDir, configPath)
    .split(sep)
    .join("/");
  void metadata;
}

/**
 * Mirrors `.dev.vars*` / `.env*` from the app root into the wrangler cache dir.
 *
 * v1 looks for local variables next to the wrangler config file, which now lives in
 * `node_modules/.vultro`; symlinks keep the root files effective and fall back to a
 * copy when symlinks are not permitted (Windows).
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
        // A single mirror failure must not block the build.
      }
    }
  }
}

/**
 * Writes the app's `cloudflare.config.ts` from `vultro.config.ts`.
 *
 * The file is a plain object literal on purpose: plugin v2 evaluates it inside the
 * dev Worker runner, which cannot load workspace TypeScript from `packages/*`, so
 * importing `toCloudflareConfig()` from there breaks `vite dev`.
 */
function writeCloudflareConfigFile(resolved: unknown, rootDir: string): void {
  try {
    const converted = toCloudflareConfig(resolved as never);
    const header = [
      "// Generated by @vultro/vite-plugin from vultro.config.ts - do not edit by hand.",
      "// Regenerated on every dev start / build; commit the result so `cf deploy`",
      "// (which reads it before building) always finds a current config.",
      "",
    ].join("\n");
    // The dev-only flag is decided at load time instead of being baked in, so the
    // committed file is identical before and after a production build.
    const body = [
      "const base = " + JSON.stringify(converted, null, 2) + ";",
      'const dev = process.env.NODE_ENV !== "production";',
      "export default dev",
      "  ? {",
      "      ...base,",
      "      worker: {",
      "        ...base.worker,",
      "        env: {",
      "          ...base.worker.env,",
      '          VULTRO_TRUST_LOCALHOST: { type: "text", value: "true" },',
      "        },",
      "      },",
      "    }",
      "  : base;",
      "",
    ].join("\n");
    writeFileSync(join(rootDir, "cloudflare.config.ts"), header + body, "utf8");
  } catch (error) {
    // A missing cloudflare.worker config is a user error, but failing the whole dev
    // server here would hide the real message; plugin v2 reports it itself.
    console.warn(
      "[vultro] could not write cloudflare.config.ts: " +
        (error instanceof Error ? error.message : String(error)),
    );
  }
}
/** Whether a request path belongs to Vultro's API / system endpoints. */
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
 * Recursively flattens Vite's plugins array (nesting is allowed).
 *//**
 * Recursively flattens Vite's plugins array (nesting is allowed).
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
 * Disables `@cloudflare/vite-plugin` for non-Cloudflare runtimes.
 *
 * Why not expand `cloudflare()` conditionally in vite.config: the app keeps a
 * single config and `vultro.config.ts` decides the runtime. Vite finishes its
 * `apply` filtering before the `config` hook runs, so this replaces every hook on
 * the plugin object with a no-op; later phases (`configResolved` /
 * `configureServer` / `buildStart` / transform, ...) see an inert object, which is
 * equivalent to the plugin not existing.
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
        // Do not delete outright: Vite caches the plugin list when the config hook
        // loop starts and would call `.call()` on `undefined` for this plugin.
        // Replacing it with a no-op is the safest option.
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
 * Invalidates added / removed `api.js` and `server.js` in Vite's module graph.
 *
 * The generated files are ordinary modules whose content may change, and Vite's
 * own watcher catches them too; but we know which files changed before it does, so
 * invalidating eagerly keeps one stale transform result from being cached. Full
 * browser reloads / worker restarts are decided by `@cloudflare/vite-plugin` and
 * Vite's HMR, so they are not triggered again here.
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
    // Vite uses `/` as the module id separator on Windows.
    for (const id of [absolute, absolute.split(sep).join("/")]) {
      const module = server.moduleGraph.getModuleById(id);
      if (module) server.moduleGraph.invalidateModule(module);
    }
  }
}

export default vultro;
export { runCodegen } from "./codegen.ts";
export {
  vultroDevTools,
  type DevToolsPosition,
  type VultroDevToolsOptions,
} from "@vultro/devtools/vite";
export type { CodegenFileStatus, CodegenRunResult } from "./codegen.ts";
export { CodegenQueue, shouldTriggerCodegen } from "./watch.ts";
export { wasmModulePlugin } from "./wasm.ts";
