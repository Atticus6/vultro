/**
 * 编译 Vultro 后端 target JS 的公共逻辑，vultro dev 与 vultro build 共用。
 *
 * 流程：
 * 1. 按需执行 codegen，并沿用项目上次选择的静态 API / 静态数据模型模式；
 * 2. 扫描 convex/，生成入口 TS（导入用户模块、组件、schema、crons 与 http router）；
 * 3. 用 Rolldown 打包成独立 ESM 文件：Bun 产物 index.js，Node 产物 index.mjs。
 *
 * 入口与产物路径分开传入：dev 两者相同（.vultro/dev），build 默认也相同
 * （.vultro/build），但自定义 --out-dir 时入口仍留在 .vultro/build，避免把
 * 中间 TS 文件写进部署目录。
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { build as rolldownBuild } from "rolldown";
import { defaultOptions } from "./args.ts";
import { detectCodegenMode, generate } from "./codegen.ts";
import { localize } from "./i18n.ts";
import { loadProject, type ConvexProject, type ProjectComponent } from "./project.ts";

/** 默认（Bun）target JS 文件名。 */
export const TARGET_FILE_NAME = "index.js";

/** 构建目标运行时。 */
export type TargetRuntime = "bun" | "node";

/** 返回指定运行时的产物文件名：Bun 用 .js，Node 用 .mjs 保证 ESM 解析。 */
export function targetFileName(target: TargetRuntime): string {
  return target === "node" ? "index.mjs" : "index.js";
}

/** 生成的入口 TS 文件名。 */
export const ENTRY_FILE_NAME = "entry.ts";

/** 入口文件要调用的运行时函数。 */
export interface TargetRuntimeSpec {
  /** 运行时入口 TS 文件的绝对路径（dev-runtime.ts / build-runtime.ts）。 */
  file: string;
  /** 入口中 await 调用的导出函数名，例如 startDevServer / startBuildServer。 */
  exportName: string;
  /** 生成文件头注释里的调用方名称（dev / build），用于排查产物来源。 */
  source: string;
}

/** buildTarget() 的参数。 */
export interface TargetBuildOptions {
  /** 项目根目录（包含 convex/）。 */
  rootDir: string;
  /** 最终 index.js / index.js.map 输出目录；相对路径按 rootDir 解析。 */
  outDir: string;
  /** 生成 entry.ts 的工作目录；省略时与 outDir 相同。 */
  entryDir?: string;
  /** 挂载前缀，需已规范化为 `/xxx` 或空字符串。 */
  prefix: string;
  /** 运行时入口信息。 */
  runtime: TargetRuntimeSpec;
  /** 目标运行时；默认 bun。 */
  target?: TargetRuntime;
  /** 打包前是否执行 codegen；默认 true。 */
  codegen?: boolean;
  /** 是否压缩产物；默认 false（dev 需要可读性，build 在调用方传 true）。 */
  minify?: boolean;
  /** sourcemap 模式；默认 "inline"。 */
  sourcemap?: "inline" | "linked" | "none";
  /** 模块版本号；省略时用 Date.now()，确保长驻进程下次重新加载新模块。 */
  version?: number;
}

/** buildTarget() 的结果。 */
export interface TargetBuildResult {
  /** 目标运行时。 */
  target: TargetRuntime;
  /** 生成的入口 TS 路径。 */
  entryFile: string;
  /** 打包后的 target JS 路径。 */
  targetFile: string;
  /** 外部 sourcemap 路径；仅 sourcemap === "linked" 时存在。 */
  sourcemapFile?: string;
  /** 本次构建使用的模块版本号。 */
  version: number;
}

interface EntryBuilder {
  entryDir: string;
  imports: string[];
  ids: Map<string, string>;
  counter: number;
}

/** 把绝对路径转成相对 entryDir 的模块说明符（统一使用 `/`）。 */
function relativeImport(entryDir: string, file: string): string {
  const path = relative(entryDir, file).split(sep).join("/");
  return path.startsWith(".") ? path : `./${path}`;
}

/** 为同一个源文件只生成一次 import，返回模块命名空间变量名。 */
function importOf(builder: EntryBuilder, file: string): string {
  const existing = builder.ids.get(file);
  if (existing) return existing;
  const id = `m${builder.counter++}`;
  builder.ids.set(file, id);
  builder.imports.push(
    `import * as ${id} from ${JSON.stringify(relativeImport(builder.entryDir, file))};`,
  );
  return id;
}

/** 读取 schema 模块导出（兼容 default 与具名 schema 两种写法）。 */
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

/** 渲染可独立打包执行的入口 TS。 */
function renderEntry(
  project: ConvexProject,
  entryDir: string,
  prefix: string,
  runtime: TargetRuntimeSpec,
): string {
  const builder: EntryBuilder = {
    entryDir,
    imports: [],
    ids: new Map(),
    counter: 0,
  };

  const runtimeId = importOf(builder, runtime.file);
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

  return [
    `// 由 @vultro/cli ${runtime.source} 生成，请勿手动修改。`,
    ...builder.imports,
    "",
    `await ${runtimeId}.${runtime.exportName}({`,
    `  prefix: ${JSON.stringify(prefix)},`,
    ...(schema ? [`  schema: ${schema},`] : []),
    `  modules: { ${modules} },`,
    ...(components ? [`  components: { ${components} },`] : []),
    `  httpRouters: ${httpRouter},`,
    ...(crons ? [`  crons: ${crons},`] : []),
    "});",
    "",
  ].join("\n");
}

/** 读取 CLI 挂载前缀环境变量并规范化为 `/xxx` 或空字符串。 */
export function resolveCliPrefix(): string {
  const prefix = (process.env.VULTRO_PREFIX ?? process.env.CONVEX_PREFIX ?? "")
    .trim()
    .replace(/^\/+|\/+$/g, "");
  return prefix ? `/${prefix}` : "";
}

/**
 * 执行 codegen、生成入口 TS 并用 Rolldown 打包为 target JS。
 *
 * 会在 entryDir 写 entry.ts，在 outDir 写对应运行时的产物（index.js / index.mjs），
 * 并在 sourcemap 为 "linked" 时额外写同名 .map。旧产物文件会被清理，避免切换
 * runtime 或 sourcemap 选项后残留过期文件。
 */
export async function buildTarget(
  options: TargetBuildOptions,
): Promise<TargetBuildResult> {
  const rootDir = resolve(options.rootDir);
  const outDir = resolve(rootDir, options.outDir);
  const entryDir = options.entryDir ? resolve(rootDir, options.entryDir) : outDir;
  const target = options.target ?? "bun";
  const version = options.version ?? Date.now();
  const convexDir = join(rootDir, "convex");

  if (options.codegen !== false) {
    // 沿用项目上次的静态 / 推断模式，避免 dev/build 把声明文件悄悄改回推断模式。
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

  mkdirSync(entryDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const entryFile = join(entryDir, ENTRY_FILE_NAME);
  writeFileSync(
    entryFile,
    renderEntry(project, entryDir, options.prefix, options.runtime),
    "utf8",
  );

  const fileName = targetFileName(target);
  const targetFile = join(outDir, fileName);
  const mapFile = `${targetFile}.map`;
  const sourcemap = options.sourcemap ?? "inline";
  // 清理所有已知的旧产物（包含切换 runtime 后另一个运行时的产物）。
  for (const leftover of ["index.js", "index.js.map", "index.mjs", "index.mjs.map"]) {
    if (leftover !== fileName && leftover !== `${fileName}.map`) {
      rmSync(join(outDir, leftover), { force: true });
    }
  }
  if (sourcemap !== "linked") rmSync(mapFile, { force: true });

  const sourcemapOption =
    sourcemap === "none" ? false : sourcemap === "linked" ? true : "inline";
  try {
    await rolldownBuild({
      input: entryFile,
      platform: "node",
      external: [/^bun:/],
      output: {
        dir: outDir,
        format: "esm",
        entryFileNames: fileName,
        minify: options.minify ?? false,
        sourcemap: sourcemapOption,
        ...(sourcemapOption === true ? { sourcemapFileNames: `${fileName}.map` } : {}),
      },
    });
  } catch (error) {
    throw new Error(
      [
        localize("Target build failed:", "target 构建失败："),
        `  - ${error instanceof Error ? error.message : String(error)}`,
      ].join("\n"),
    );
  }
  if (!existsSync(targetFile)) {
    throw new Error(`Rolldown did not produce ${fileName}`);
  }

  return {
    target,
    entryFile,
    targetFile,
    ...(sourcemap === "linked" && existsSync(mapFile)
      ? { sourcemapFile: mapFile }
      : {}),
    version,
  };
}
