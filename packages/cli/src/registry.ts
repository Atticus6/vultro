/** 扫描 Convex 项目并生成 Nitro 打包用的静态注册表。 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join, relative, sep } from "node:path";
import { defaultOptions } from "./args.ts";
import { detectCodegenMode, generate } from "./codegen.ts";
import { localize } from "./i18n.ts";
import { loadProject, type ConvexProject, type ProjectComponent } from "./project.ts";

interface EntryBuilder {
  entryDir: string;
  imports: string[];
  ids: Map<string, string>;
  counter: number;
}

/** 解析真实路径；路径不存在时退回原值。 */
function safeRealpath(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
}

/** 把绝对路径转成相对 entryDir 的模块说明符（统一使用 `/`）。 */
function relativeImport(entryDir: string, file: string): string {
  // 两侧都先解符号链接：macOS 的 /tmp、/var 指向 /private，混合真实路径会让
  // 相对层级错位（例如临时目录中的 entry 少一级 ".." 导致模块解析失败）。
  const path = relative(safeRealpath(entryDir), safeRealpath(file))
    .split(sep)
    .join("/");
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

/** 渲染由 Nitro 运行时插件导入的注册表。 */
function renderEntry(project: ConvexProject, entryDir: string, prefix: string): string {
  const builder: EntryBuilder = {
    entryDir,
    imports: [],
    ids: new Map(),
    counter: 0,
  };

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
    ? `(Reflect.get(${importOf(builder, project.cronsPath)}, "default") ?? Reflect.get(${importOf(builder, project.cronsPath)}, "crons"))`
    : undefined;
  const httpPath = project.sourceFiles.find((file) =>
    /^http\.[^.]+$/.test(file.slice(project.convexDir.length + 1)),
  );
  const httpRouter = httpPath
    ? // 两种导出形式只需一种；动态读取回退值，避免 bundler 对可选导出发出警告。
      `[Reflect.get(${importOf(builder, httpPath)}, "default") ?? Reflect.get(${importOf(builder, httpPath)}, "httpRouter")].filter(Boolean)`
    : "[]";

  return [
    "// 由 @vultro/cli 生成，请勿手动修改。",
    ...builder.imports,
    "",
    "export default {",
    `  prefix: ${JSON.stringify(prefix)},`,
    ...(schema ? [`  schema: ${schema},`] : []),
    `  modules: { ${modules} },`,
    ...(components ? [`  components: { ${components} },`] : []),
    `  httpRouters: ${httpRouter},`,
    ...(crons ? [`  crons: ${crons},`] : []),
    "};",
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

/** 按需执行 codegen，生成并返回 Nitro 要导入的注册表文件路径。 */
export async function writeRegistry(
  rootDir: string,
  entryDir: string,
  prefix: string,
  codegen: boolean,
): Promise<string> {
  const version = Date.now();
  const convexDir = join(rootDir, "convex");

  if (codegen) {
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
  const entryFile = join(entryDir, "entry.ts");
  const source = renderEntry(project, entryDir, prefix);
  if (!existsSync(entryFile) || readFileSync(entryFile, "utf8") !== source) {
    writeFileSync(entryFile, source, "utf8");
  }
  return entryFile;
}
