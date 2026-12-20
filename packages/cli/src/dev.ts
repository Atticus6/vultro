/**
 * vultro dev：不依赖 Nitro 的独立 Bun 后端开发服务。
 *
 * 流程：
 * 1. codegen 并扫描 convex/，生成 .vultro/dev/entry.ts；
 * 2. 用 Bun.build（target: bun）打包成 .vultro/dev/index.js；
 * 3. 用独立 Bun 子进程执行该 target JS 文件；
 * 4. 监听 convex/ 变化，重新构建 target 并重启子进程。
 */
import {
  existsSync,
  mkdirSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { CliOptions } from "./args.ts";
import { defaultOptions } from "./args.ts";
import { readAgentStatus, writeAgentStatus } from "./agent-status.ts";
import { detectCodegenMode, generate } from "./codegen.ts";
import { localize } from "./i18n.ts";
import {
  findProjectDir,
  loadProject,
  type ConvexProject,
  type ProjectComponent,
} from "./project.ts";

/** 默认开发端口；独立于 Nitro。 */
export const DEFAULT_DEV_PORT = 3100;
/** 默认监听地址。 */
const DEFAULT_DEV_HOST = "127.0.0.1";
/** 生成入口与 target JS 的目录。 */
const DEV_DIR = join(".vultro", "dev");
/** 生成的 target JS 文件名。 */
const TARGET_FILE = "index.js";

interface DevEnv {
  host: string;
  port: number;
  prefix: string;
  adminToken?: string;
  deploymentUrl?: string;
  dbPathConfig: string;
  dashboardUrl?: string | false;
}

interface EntryBuilder {
  devDir: string;
  imports: string[];
  ids: Map<string, string>;
  counter: number;
}

function relativeImport(fromDir: string, file: string): string {
  const path = relative(fromDir, file).split(sep).join("/");
  return path.startsWith(".") ? path : `./${path}`;
}

function importOf(builder: EntryBuilder, file: string): string {
  const existing = builder.ids.get(file);
  if (existing) return existing;
  const id = `m${builder.counter++}`;
  builder.ids.set(file, id);
  builder.imports.push(
    `import * as ${id} from ${JSON.stringify(relativeImport(builder.devDir, file))};`,
  );
  return id;
}

function schemaRef(
  builder: EntryBuilder,
  file: string,
  exportName: "default" | "schema" | undefined,
): string {
  const id = importOf(builder, file);
  return exportName === "schema" ? `${id}.schema` : `${id}.default`;
}

/** 生成组件注册表达式（递归子组件）。 */
function componentExpression(
  builder: EntryBuilder,
  component: ProjectComponent,
): string {
  const parts: string[] = [];
  const modules = component.modules
    .map(
      (module) =>
        `${JSON.stringify(module.name)}: ${importOf(builder, module.filePath)}`,
    )
    .join(", ");
  parts.push(`modules: { ${modules} }`);
  if (component.schemaPath) {
    parts.push(
      `schema: ${schemaRef(builder, component.schemaPath, component.schemaExportName)}`,
    );
  }
  const children = component.children
    .map(
      (child) =>
        `${JSON.stringify(child.name)}: ${componentExpression(builder, child)}`,
    )
    .join(", ");
  if (children) parts.push(`components: { ${children} }`);
  return `{ ${parts.join(", ")} }`;
}

/** 渲染可独立打包执行的入口 TS；打包后会成为 .vultro/dev/index.js。 */
function renderEntry(
  project: ConvexProject,
  devDir: string,
  prefix: string,
): { entry: string; imports: number } {
  const builder: EntryBuilder = {
    devDir,
    imports: [],
    ids: new Map(),
    counter: 0,
  };

  const runtimeFile = fileURLToPath(
    new URL("./dev-runtime.ts", import.meta.url),
  );
  const runtimeId = importOf(builder, runtimeFile);

  const modules = project.modules
    .map(
      (module) =>
        `${JSON.stringify(module.name)}: ${importOf(builder, module.filePath)}`,
    )
    .join(", ");
  const components = project.components
    .map(
      (component) =>
        `${JSON.stringify(component.name)}: ${componentExpression(builder, component)}`,
    )
    .join(", ");
  const schema = project.schemaPath
    ? schemaRef(builder, project.schemaPath, project.schemaExportName)
    : undefined;
  const crons = project.cronsPath
    ? `(${importOf(builder, project.cronsPath)}.default ?? ${importOf(builder, project.cronsPath)}.crons)`
    : undefined;
  const httpPath = project.sourceFiles.find((file) =>
    /^http\.[^.]+$/.test(file.slice(project.convexDir.length + 1)),
  );
  const httpRouter = httpPath
    ? `[${importOf(builder, httpPath)}.default ?? ${importOf(builder, httpPath)}.httpRouter].filter(Boolean)`
    : "[]";

  const code = [
    "// 由 @vultro/cli dev 生成，请勿手动修改。",
    ...builder.imports,
    "",
    `await ${runtimeId}.startDevServer({`,
    `  prefix: ${JSON.stringify(prefix)},`,
    ...(schema ? [`  schema: ${schema},`] : []),
    `  modules: { ${modules} },`,
    ...(components ? [`  components: { ${components} },`] : []),
    `  httpRouters: ${httpRouter},`,
    ...(crons ? [`  crons: ${crons},`] : []),
    "});",
    "",
  ].join("\n");
  return { entry: code, imports: builder.imports.length };
}

/** 编译 target JS 之前先确保 _generated 最新并生成入口。 */
async function buildTarget(
  rootDir: string,
  options: CliOptions,
  prefix: string,
): Promise<string> {
  const version = Date.now();
  const convexDir = join(rootDir, "convex");
  const codegen = options.codegen !== false;
  if (codegen) {
    const detected = detectCodegenMode(convexDir);
    await generate(
      {
        ...defaultOptions(),
        command: "codegen",
        dir: rootDir,
        typecheck: "disable",
        staticApi: detected.staticApi,
        staticDataModel: detected.staticDataModel,
      },
      { refreshModules: true, moduleVersion: version },
    );
  }

  const project = await loadProject({
    dir: rootDir,
    refreshModules: true,
    bootstrapGeneratedServer: true,
    moduleVersion: version,
  });
  if (project.moduleErrors.length > 0) {
    throw new Error(
      [
        localize("The following modules failed to load:", "以下模块加载失败："),
        ...project.moduleErrors.map(
          (error) => `  - ${error.relativePath}: ${error.message}`,
        ),
      ].join("\n"),
    );
  }

  const devDir = join(rootDir, DEV_DIR);
  mkdirSync(devDir, { recursive: true });
  const entryFile = join(devDir, "entry.ts");
  const { entry } = renderEntry(project, devDir, prefix);
  writeFileSync(entryFile, entry, "utf8");

  const result = await Bun.build({
    entrypoints: [entryFile],
    target: "bun",
    format: "esm",
    sourcemap: "inline",
  });
  if (!result.success) {
    throw new Error(
      [
        localize("Target build failed:", "target 构建失败："),
        ...result.logs.map((log) => `  - ${log.message}`),
      ].join("\n"),
    );
  }
  const artifact =
    result.outputs.find((output) => output.kind === "entry-point") ??
    result.outputs[0];
  if (!artifact) throw new Error("Bun.build did not produce any output");
  const targetFile = join(devDir, TARGET_FILE);
  writeFileSync(targetFile, await artifact.text(), "utf8");
  return targetFile;
}

function normalizedHost(host: string): string {
  if (host === "0.0.0.0") return "127.0.0.1";
  if (host === "::" || host === "[::]") return "[::1]";
  if (host.includes(":") && !host.startsWith("[")) return `[${host}]`;
  return host;
}

function dashboardLink(
  options: CliOptions,
  backendUrl: string,
  adminToken?: string,
): string | undefined {
  if (options.dashboardUrl === false) return undefined;
  const base =
    options.dashboardUrl ??
    process.env.DASHBOARD_URL ??
    "https://dashboard-embedded.vultro.app/";
  const url = new URL(base);
  url.searchParams.set("deploymentUrl", backendUrl);
  url.searchParams.set("adminKey", adminToken || "local");
  return url.href;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 启动独立 dev：构建 target JS 并用子进程执行。 */
export async function runDev(options: CliOptions): Promise<number> {
  const rootDir = findProjectDir(options.dir);
  const host = options.devHost || DEFAULT_DEV_HOST;
  const port = options.devPort ?? DEFAULT_DEV_PORT;
  const prefix = (process.env.VULTRO_PREFIX ?? process.env.CONVEX_PREFIX ?? "")
    .trim()
    .replace(/^\/+|\/+$/g, "");
  const normalizedPrefix = prefix ? `/${prefix}` : "";
  const adminToken =
    process.env.CONVEX_ADMIN_TOKEN ??
    process.env.VULTRO_ADMIN_TOKEN ??
    undefined;
  const deploymentUrl =
    process.env.CONVEX_URL || process.env.VULTRO_URL || undefined;
  const persisted = options.persist !== false;
  const dbPathConfig =
    process.env.CONVEX_SQLITE_PATH ||
    (persisted ? ".vultro/data/convex.sqlite" : ":memory:");
  const dbPathDisplay =
    dbPathConfig === ":memory:" ? ":memory:" : resolve(rootDir, dbPathConfig);
  const env: DevEnv = {
    host,
    port,
    prefix: normalizedPrefix,
    adminToken,
    deploymentUrl,
    dbPathConfig,
    dashboardUrl: options.dashboardUrl,
  };
  const backendUrl =
    `http://${normalizedHost(host)}:${port}${normalizedPrefix}`.replace(
      /\/+$/,
      "",
    );

  const childEnv: Record<string, string> = {
    ...(process.env as Record<string, string>),
    VULTRO_DEV_HOST: env.host,
    VULTRO_DEV_PORT: String(env.port),
    VULTRO_DEV_PREFIX: env.prefix,
    VULTRO_DEV_DB_PATH: env.dbPathConfig,
    ...(env.adminToken ? { VULTRO_DEV_ADMIN_TOKEN: env.adminToken } : {}),
    ...(env.deploymentUrl
      ? { VULTRO_DEV_DEPLOYMENT_URL: env.deploymentUrl }
      : {}),
  };

  let watcher: FSWatcher | undefined;
  let reloadTimer: ReturnType<typeof setTimeout> | undefined;
  let currentChild: Bun.Subprocess | undefined;
  let lastChildPid: number | undefined;
  const stopping = new WeakSet<object>();
  let closing = false;
  let reloading = false;
  let reloadAgain = false;
  let resolveDone!: (code: number) => void;
  const finished = new Promise<number>((resolve) => {
    resolveDone = resolve;
  });

  const markStoppedIfOurs = (): void => {
    const status = readAgentStatus(rootDir);
    if (
      status &&
      !status.stopped &&
      lastChildPid !== undefined &&
      status.pid === lastChildPid
    ) {
      writeAgentStatus(rootDir, { ready: false, stopped: true });
    }
  };

  const stopChild = async (): Promise<void> => {
    const child = currentChild;
    if (!child) return;
    currentChild = undefined;
    stopping.add(child);
    try {
      child.kill("SIGTERM");
    } catch {
      // 进程可能已退出
    }
    const exited = await Promise.race([
      child.exited.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2500)),
    ]);
    if (!exited) {
      try {
        child.kill("SIGKILL");
      } catch {
        // 已退出
      }
      await child.exited.catch(() => undefined);
    }
    markStoppedIfOurs();
  };

  const spawnChild = (targetFile: string): Bun.Subprocess => {
    const child = Bun.spawn([process.execPath, targetFile], {
      cwd: rootDir,
      env: childEnv,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    lastChildPid = child.pid;
    child.exited.then((code) => {
      if (stopping.has(child)) return;
      if (currentChild !== child) return;
      currentChild = undefined;
      if (!closing) {
        console.error(
          localize(
            `✖ Backend process exited (code ${code})`,
            `✖ 后端进程已退出（退出码 ${code}）`,
          ),
        );
        markStoppedIfOurs();
        void shutdown(code === 0 ? 1 : code);
      }
    });
    return child;
  };

  const shutdown = async (exitCode = 0): Promise<void> => {
    if (closing) return;
    closing = true;
    if (reloadTimer) clearTimeout(reloadTimer);
    watcher?.close();
    await stopChild();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    resolveDone(exitCode);
  };
  const onSignal = (): void => {
    void shutdown(0);
  };

  const scheduleReload = (): void => {
    if (closing) return;
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
      reloadTimer = undefined;
      void reload();
    }, 120);
  };

  const reload = async (): Promise<void> => {
    if (closing) return;
    if (reloading) {
      reloadAgain = true;
      return;
    }
    reloading = true;
    try {
      const targetFile = await buildTarget(rootDir, options, normalizedPrefix);
      if (closing) return;
      await stopChild();
      if (closing) return;
      currentChild = spawnChild(targetFile);
      console.log(localize("➜ Backend reloaded", "➜ 后端已重新加载"));
    } catch (error) {
      console.error(
        localize(
          `✖ reload failed: ${errorMessage(error)}`,
          `✖ 重新加载失败：${errorMessage(error)}`,
        ),
      );
    } finally {
      reloading = false;
      if (reloadAgain && !closing) {
        reloadAgain = false;
        scheduleReload();
      }
    }
  };

  try {
    const targetFile = await buildTarget(rootDir, options, normalizedPrefix);
    currentChild = spawnChild(targetFile);

    console.log(localize(`➜ Backend: ${backendUrl}`, `➜ 后端: ${backendUrl}`));
    console.log(
      localize(
        `➜ Target: ${relative(rootDir, targetFile)}`,
        `➜ 目标文件: ${relative(rootDir, targetFile)}`,
      ),
    );
    console.log(
      localize(`➜ Data: ${dbPathDisplay}`, `➜ 数据: ${dbPathDisplay}`),
    );
    const dashboard = dashboardLink(options, backendUrl, adminToken);
    if (dashboard) {
      console.log(
        localize(`➜ Dashboard: ${dashboard}`, `➜ 控制台: ${dashboard}`),
      );
    }

    const convexDir = join(rootDir, "convex");
    if (existsSync(convexDir)) {
      try {
        watcher = watch(convexDir, { recursive: true }, (_event, filename) => {
          const name = filename ? String(filename) : "";
          if (name.includes("_generated") || name.includes("node_modules")) {
            return;
          }
          scheduleReload();
        });
      } catch (error) {
        console.warn(
          localize(
            `! File watch unavailable: ${errorMessage(error)}`,
            `! 无法监听文件变化：${errorMessage(error)}`,
          ),
        );
      }
    }
  } catch (error) {
    watcher?.close();
    await stopChild();
    throw error;
  }

  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  return await finished;
}
